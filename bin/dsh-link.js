#!/usr/bin/env node
/**
 * dsh-link CLI（M0 + 最小 M1/M2 可用闭环）
 *
 *   dsh-link probe [--json] [--no-su] [--bg-wait 5]    M0 十项探测
 *   dsh-link caps                                       本机能力表
 *   dsh-link serve [--port 47820] [--name pc]           启动 daemon，打印配对码
 *   dsh-link pair <host:port> --code 123456              仅配对（保存信任后退出）
 *   dsh-link exec <host:port> --cmd "id" [--tier shell]  配对并执行（已信任则免码）
 *   dsh-link self --cmd "id" [--tier shell]              本机执行（peer=self）
 *   dsh-link peers                                       查看已信任设备与最近连接
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { detectPlatform, probeCapabilities } from '../src/exec/tiers.js';
import { Daemon } from '../src/daemon.js';
import { LinkError } from '../src/errors.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const cmd = argv[0];

function opt(name, def) {
  const i = argv.indexOf(name);
  if (i === -1) return def;
  return argv[i + 1] ?? def;
}
const has = (name) => argv.includes(name);

function usage() {
  console.log(`dsh-link <命令>

  probe [--json] [--no-su] [--bg-wait 5]        运行 M0 的 10 项探测
  caps                                          打印本机能力表（JSON）
  serve [--port 47820] [--name pc]              启动 daemon，打印二维码载荷与 6 位配对码
  pair <host:port> --code 123456                配对并保存信任
  exec <host:port> --cmd "id" [--tier shell]    向对端执行命令（已信任免配对码）
  self --cmd "id" [--tier shell]                本机执行（peer=self）
  peers                                         查看已信任设备
`);
}

function lanIPs() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push({ name, ip: ni.address });
    }
  }
  return out;
}

async function runServe() {
  const port = Number(opt('--port', 47820));
  const name = opt('--name', os.hostname());
  const dir = opt('--dir', undefined);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });

  const daemon = new Daemon({
    dir,
    device: { name },
    askApproval: async (req) => {
      // 无交互终端（headless）一律拒绝，对应方案三（二）的桌面规则
      if (!process.stdin.isTTY) {
        console.log(`[确认] 无交互终端，按拒绝处理：${req.tier} ${req.cmd}`);
        return false;
      }
      // 手机端由 UI 弹确认；CLI 用终端 y/N，60 秒未答按拒绝
      process.stdout.write(
        `\n[确认] 对端=${req.peer} 档位=${req.tier} 原因=${req.reasons.join(',')}\n  命令: ${req.cmd}\n` +
          (req.danger?.length ? `  命中: ${req.danger.map((d) => d.rule).join(', ')}\n` : '')
      );
      const ans = await new Promise((resolve) => {
        let done = false;
        const t = setTimeout(() => {
          if (!done) {
            done = true;
            resolve('');
          }
        }, 60_000);
        rl.once('line', (line) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve(line.trim());
        });
      });
      return /^y(es)?$/i.test(ans);
    },
    log: (m) => console.log(`[daemon] ${m}`)
  });

  const { port: actual, fp, certFp } = await daemon.start({ host: '0.0.0.0', port });
  const caps = await daemon.capabilities();
  const ips = lanIPs();
  const ip = ips[0]?.ip || '127.0.0.1';

  console.log(`\ndsh-link daemon 已启动`);
  console.log(`  设备名 : ${name}`);
  console.log(`  身份指纹: ${fp}`);
  console.log(`  证书指纹: ${certFp}`);
  console.log(`  监听   : 0.0.0.0:${actual}`);
  console.log(`  本机地址: ${ips.map((i) => `${i.ip} (${i.name})`).join(', ') || '无局域网地址'}`);
  console.log(`  能力   : ${Object.entries(caps.tiers).map(([k, v]) => `${k}=${v.available ? '✓' : '✗'}`).join(' ')}`);

  let offer = await daemon.createOffer({ ip });
  const showOffer = (o) => {
    console.log(`\n配对码: ${o.code}（5 分钟内有效，一次性）`);
    console.log(`二维码载荷: ${o.payload}`);
    console.log('另一端执行: dsh-link pair <ip:port> --code ' + o.code);
    console.log('命令: o=新配对码  p=对端列表  q=退出');
  };
  showOffer(offer);

  rl.on('line', async (line) => {
    const c = line.trim();
    if (c === 'o') {
      offer = await daemon.createOffer({ ip });
      showOffer(offer);
    } else if (c === 'p') {
      console.log(JSON.stringify(daemon.listPeers(), null, 2));
    } else if (c === 'q') {
      daemon.stop();
      rl.close();
      process.exit(0);
    }
  });
  const keep = setInterval(async () => {
    if (Date.now() > offer.expiresAt) {
      offer = await daemon.createOffer({ ip });
      console.log(`\n（旧配对码已过期）新配对码: ${offer.code}`);
      console.log(`二维码载荷: ${offer.payload}`);
    }
  }, 5000);
  keep.unref?.();
}

async function makeClientDaemon(name) {
  return new Daemon({
    device: { name: name || `${os.hostname()}-cli` },
    askApproval: async (req) => {
      console.log(`[确认] ${req.tier} ${req.cmd}（${req.reasons.join(',')}）`);
      return /^y/i.test(opt('--yes', 'n')) || has('--yes');
    },
    log: () => {}
  });
}

function parseHostPort(s) {
  const [host, port] = s.split(':');
  return { host, port: Number(port || 47820) };
}

async function runPair() {
  const target = argv[1];
  if (!target) throw new Error('用法: dsh-link pair <host:port> --code 123456');
  const daemon = await makeClientDaemon();
  const { host, port } = parseHostPort(target);
  const res = await daemon.connectTo({ host, port, code: opt('--code', null), expectedFp: opt('--fp', null) });
  console.log(`已配对: ${res.device?.name || 'unknown'}  指纹 ${res.fp}`);
  daemon.saveTrust();
  daemon.stop();
}

async function runExec() {
  const target = argv[1];
  const tierName = opt('--tier', 'shell');
  const command = opt('--cmd', null);
  const timeout = Number(opt('--timeout', 30000));
  if (!target || !command) throw new Error('用法: dsh-link exec <host:port> --cmd "id" [--tier shell] [--code 123456]');
  const daemon = await makeClientDaemon();
  const { host, port } = parseHostPort(target);
  const conn = await daemon.connectTo({ host, port, code: opt('--code', null), token: opt('--token', null), expectedFp: opt('--fp', null) });
  const r = await daemon.invoke('exec', { peer: conn.fp, shell: tierName, cmd: command, timeoutMs: timeout });
  printExec(r);
  daemon.stop();
  process.exitCode = r.exit === 0 ? 0 : 1;
}

function printExec(r) {
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  console.log(
    `\n[exit=${r.exit} tier=${r.tier} root_kind=${r.root_kind} ${r.duration_ms}ms` +
      `${r.truncated ? ' truncated output_id=' + r.output_id : ''}]`
  );
}

async function runSelf() {
  const tierName = opt('--tier', 'shell');
  const command = opt('--cmd', null);
  const timeout = Number(opt('--timeout', 30000));
  if (!command) throw new Error('用法: dsh-link self --cmd "id" [--tier shell]');
  const daemon = new Daemon({
    device: { name: `${os.hostname()}-self` },
    askApproval: async () => has('--yes')
  });
  const r = await daemon.invoke('exec', { peer: 'self', shell: tierName, cmd: command, timeoutMs: timeout });
  printExec(r);
  process.exitCode = r.exit === 0 ? 0 : 1;
}

function runPeers() {
  // 只读：展示信任库中的设备
  const dir = opt('--dir', path.join(os.homedir(), '.dsh-link'));
  const d = new Daemon({ dir, device: { name: 'peers' } });
  const entries = Object.values(d.trust.entries).filter((e) => !e.name.startsWith('cert:'));
  console.log(JSON.stringify({ trusted: entries, certs: Object.values(d.trust.entries).filter((e) => e.name.startsWith('cert:')) }, null, 2));
}

try {
  if (!cmd || cmd === '-h' || cmd === '--help') {
    usage();
    process.exit(0);
  } else if (cmd === 'version' || cmd === '--version') {
    console.log('dsh-link 0.4.0');
  } else if (cmd === 'probe') {
    const child = spawn(process.execPath, [path.join(root, 'scripts', 'probe.mjs'), ...argv.slice(1)], { stdio: 'inherit' });
    child.on('close', (code) => process.exit(code ?? 0));
  } else if (cmd === 'caps') {
    const platform = detectPlatform();
    const { caps } = await probeCapabilities({ platform });
    console.log(JSON.stringify(caps, null, 2));
  } else if (cmd === 'serve') {
    await runServe();
  } else if (cmd === 'pair') {
    await runPair();
  } else if (cmd === 'exec') {
    await runExec();
  } else if (cmd === 'self') {
    await runSelf();
  } else if (cmd === 'peers') {
    runPeers();
  } else {
    console.error(`未知命令：${cmd}\n`);
    usage();
    process.exit(1);
  }
} catch (e) {
  if (e instanceof LinkError || e?.code) {
    console.error(`[${e.code || 'ERR'}] ${e.message}`);
    process.exit(2);
  }
  console.error(e?.stack || String(e));
  process.exit(1);
}
