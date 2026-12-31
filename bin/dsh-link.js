#!/usr/bin/env node
/**
 * dsh-link CLI
 *
 *   dsh-link probe [--json] [--no-su] [--bg-wait 5]         M0 十项探测
 *   dsh-link caps                                           本机能力表
 *   dsh-link serve [--port 47820] [--name pc] [--discovery] 启动 daemon，打印配对码
 *   dsh-link pair <host:port> --code 123456 | --payload URL 配对并保存信任
 *   dsh-link exec <host:port> --cmd "id" [--tier shell] [--bg] 向对端执行命令
 *   dsh-link self --cmd "id" [--tier shell]                 本机执行（peer=self）
 *   dsh-link job <host:port> <job_id> [--action status|output|kill]
 *   dsh-link fs <host:port> --kind ls --path / [--pattern x]
 *   dsh-link info <host:port> [--sections core,storage]
 *   dsh-link pull <host:port> <remotePath> [--dest local]
 *   dsh-link push <host:port> <localPath> [--dest remote]
 *   dsh-link unpair <fp|name>                                解除配对
 *   dsh-link peers                                           查看信任库与地址
 *   dsh-link discover                                        局域网发现对端
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { detectPlatform, probeCapabilities } from '../src/exec/tiers.js';
import { Daemon } from '../src/daemon.js';
import { LinkError } from '../src/errors.js';
import { parsePairPayload } from '../src/identity.js';
import { browse } from '../src/discovery.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const argv = process.argv.slice(2);
const cmd = argv[0];

function opt(name, def) {
  const i = argv.indexOf(name);
  if (i === -1) return def;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) return def;
  return v;
}
const has = (name) => argv.includes(name);

function usage() {
  console.log(`dsh-link ${pkg.version} — DSH 内网双端调试

  probe [--json] [--no-su] [--bg-wait 5]        运行 M0 的 10 项探测
  caps                                          打印本机能力表（JSON）
  serve [--port 47820] [--name pc] [--discovery] 启动 daemon，打印二维码载荷与 6 位配对码
  pair <host:port> --code 123456                配对并保存信任（也支持 --payload dshlink://...）
  exec <host:port> --cmd "id" [--tier shell] [--bg] [--timeout ms]  向对端执行命令
  self --cmd "id" [--tier shell] [--yes]        本机执行（peer=self）
  job <host:port> <job_id> [--action status|output|kill]            后台任务
  fs <host:port> --kind ls --path / [--pattern x] [--shell shell]    文件调查
  info <host:port> [--sections core,storage]    设备画像（按节）
  pull <host:port> <remotePath> [--dest local]  从对端拉取文件（sha256 校验、断点续传）
  push <host:port> <localPath> [--dest remote]  推文件到对端
  unpair <fp|name>                              解除配对并销毁授权
  peers                                         查看信任库、地址簿与最近连接
  discover [--timeout 1500]                     局域网发现对端（UDP 组播）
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

function parseHostPort(s) {
  if (!s) throw new Error('需要 <host:port>');
  const i = s.lastIndexOf(':');
  if (i === -1) return { host: s, port: 47820 };
  return { host: s.slice(0, i), port: Number(s.slice(i + 1)) };
}

async function makeClientDaemon(name) {
  return new Daemon({
    dir: opt('--dir', undefined),
    device: { name: name || `${os.hostname()}-cli` },
    askApproval: async (req) => {
      console.log(`[确认] ${req.tier} ${req.cmd}（${req.reasons.join(',')}）`);
      return has('--yes');
    },
    log: () => {}
  });
}

/** 连接一个已信任（或本次刚配对）的对端，执行完统一 stop */
async function withRemote(target, fn) {
  const daemon = await makeClientDaemon();
  const { host, port } = parseHostPort(target);
  const conn = await daemon.connectTo({
    host,
    port,
    code: opt('--code', null),
    token: opt('--token', null),
    expectedFp: opt('--fp', null)
  });
  try {
    return await fn(daemon, conn.fp);
  } finally {
    daemon.stop();
  }
}

function printExec(r) {
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  console.log(
    `\n[exit=${r.exit} tier=${r.tier} root_kind=${r.root_kind} ${r.duration_ms}ms` +
      `${r.truncated ? ' truncated output_id=' + r.output_id : ''}]`
  );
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

  const { port: actual, fp, certFp } = await daemon.start({ host: '0.0.0.0', port, discovery: has('--discovery') });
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

async function runPair() {
  const target = opt('--payload', null) ? null : argv[1];
  const payload = opt('--payload', null);
  const daemon = await makeClientDaemon();
  let res;
  if (payload) {
    const parsed = parsePairPayload(payload);
    if (!parsed) throw new Error('无法解析配对载荷');
    res = await daemon.connectTo({
      host: parsed.ip,
      port: parsed.port,
      token: parsed.token,
      expectedFp: parsed.fp
    });
  } else {
    if (!target) throw new Error('用法: dsh-link pair <host:port> --code 123456  或  --payload dshlink://...');
    const { host, port } = parseHostPort(target);
    res = await daemon.connectTo({ host, port, code: opt('--code', null), expectedFp: opt('--fp', null) });
  }
  console.log(`已配对: ${res.device?.name || 'unknown'}  指纹 ${res.fp}`);
  daemon.saveTrust();
  daemon.stop();
}

async function runExec() {
  const target = argv[1];
  const tierName = opt('--tier', 'shell');
  const command = opt('--cmd', null);
  const timeout = Number(opt('--timeout', 30000));
  const bg = has('--bg');
  if (!target || !command) throw new Error('用法: dsh-link exec <host:port> --cmd "id" [--tier shell] [--bg] [--code 123456]');
  await withRemote(target, async (daemon, fp) => {
    const params = { peer: fp, shell: tierName, cmd: command, timeoutMs: timeout };
    if (bg) {
      const r = await daemon.invoke('exec', { ...params, bg: true, idempotent: has('--idempotent') });
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    const r = await daemon.invoke('exec', params);
    printExec(r);
    process.exitCode = r.exit === 0 ? 0 : 1;
  });
}

async function runSelf() {
  const tierName = opt('--tier', 'shell');
  const command = opt('--cmd', null);
  const timeout = Number(opt('--timeout', 30000));
  if (!command) throw new Error('用法: dsh-link self --cmd "id" [--tier shell] [--yes]');
  const daemon = new Daemon({
    dir: opt('--dir', undefined),
    device: { name: `${os.hostname()}-self` },
    askApproval: async () => has('--yes')
  });
  try {
    if (has('--bg')) {
      const r = await daemon.invoke('exec', { peer: 'self', shell: tierName, cmd: command, bg: true });
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    const r = await daemon.invoke('exec', { peer: 'self', shell: tierName, cmd: command, timeoutMs: timeout });
    printExec(r);
    process.exitCode = r.exit === 0 ? 0 : 1;
  } finally {
    daemon.stop();
  }
}

async function runJob() {
  const target = argv[1];
  const jobId = argv[2];
  const action = opt('--action', 'status');
  if (!target || !jobId) throw new Error('用法: dsh-link job <host:port> <job_id> [--action status|output|kill]');
  await withRemote(target, async (daemon, fp) => {
    const r = await daemon.invoke('job', { peer: fp, job_id: jobId, action });
    if (action === 'output') {
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      console.log(`\n[state=${r.state} exit=${r.exit}${r.truncated ? ' truncated output_id=' + r.output_id : ''}]`);
    } else {
      console.log(JSON.stringify(r, null, 2));
    }
  });
}

async function runFs() {
  const target = argv[1];
  const kind = opt('--kind', 'ls');
  const p = opt('--path', null);
  if (!target || !p) throw new Error('用法: dsh-link fs <host:port> --kind ls --path / [--pattern x]');
  await withRemote(target, async (daemon, fp) => {
    const r = await daemon.invoke('fs', { peer: fp, kind, path: p, pattern: opt('--pattern', undefined), shell: opt('--shell', undefined) });
    process.stdout.write(r.output || '');
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.output_id) console.log(`\n[truncated output_id=${r.output_id}]`);
  });
}

async function runInfo() {
  const target = argv[1];
  if (!target) throw new Error('用法: dsh-link info <host:port> [--sections core,storage]');
  await withRemote(target, async (daemon, fp) => {
    const r = await daemon.invoke('info', { peer: fp, sections: opt('--sections', 'core'), shell: opt('--shell', undefined) });
    console.log(JSON.stringify(r, null, 2));
  });
}

async function runPull() {
  const target = argv[1];
  const remotePath = argv[2];
  if (!target || !remotePath) throw new Error('用法: dsh-link pull <host:port> <remotePath> [--dest local]');
  await withRemote(target, async (daemon, fp) => {
    const r = await daemon.invoke('transfer', {
      peer: fp,
      direction: 'pull',
      path: remotePath,
      dest: opt('--dest', undefined),
      offset: opt('--offset', undefined) !== undefined ? Number(opt('--offset')) : undefined
    });
    console.log(JSON.stringify(r, null, 2));
  });
}

async function runPush() {
  const target = argv[1];
  const localPath = argv[2];
  if (!target || !localPath) throw new Error('用法: dsh-link push <host:port> <localPath> [--dest remote]');
  await withRemote(target, async (daemon, fp) => {
    const r = await daemon.invoke('transfer', {
      peer: fp,
      direction: 'push',
      path: localPath,
      dest: opt('--dest', undefined)
    });
    console.log(JSON.stringify(r, null, 2));
  });
}

async function runUnpair() {
  const who = argv[1];
  if (!who) throw new Error('用法: dsh-link unpair <fp|name|host:port>');
  const dir = opt('--dir', undefined);
  const daemon = new Daemon({ dir, device: { name: 'unpair' }, log: () => {} });

  // 允许用 host:port 指定：按地址簿反查指纹
  let target = who;
  if (/^[^:]+:\d+$/.test(who)) {
    const hit = Object.entries(daemon.addresses).find(([, a]) => `${a.host}:${a.port}` === who);
    if (!hit) throw new Error(`地址簿里没有 ${who}`);
    target = hit[0];
  }
  const fp = target;
  let peerRevoked = false;
  // 先尝试连上对端发撤销，让对方也删掉信任；连不上就只清本机
  const addr = daemon.addresses[fp];
  if (addr) {
    try {
      const session = await daemon._open({ host: addr.host, port: addr.port, expectedFp: fp });
      const r = await session.request('unpair.revoke', {}, { timeoutMs: 3000 });
      peerRevoked = !!r?.revoked;
      session.close('unpaired-local');
    } catch (e) {
      console.error(`[warn] 无法通知对端撤销：${e.code || e.message}`);
    }
  }
  const r = await daemon._unpair({ peer: fp });
  console.log(JSON.stringify({ ...r, peer_revoked: peerRevoked || r.peer_revoked }, null, 2));
  daemon.stop();
}

function runPeers() {
  const dir = opt('--dir', path.join(os.homedir(), '.dsh-link'));
  const d = new Daemon({ dir, device: { name: 'peers' } });
  const entries = Object.values(d.trust.entries).filter((e) => !e.name.startsWith('cert:'));
  console.log(
    JSON.stringify(
      {
        trusted: entries,
        certs: Object.values(d.trust.entries).filter((e) => e.name.startsWith('cert:')),
        addresses: d.addresses
      },
      null,
      2
    )
  );
  d.stop();
}

async function runDiscover() {
  const list = await browse({ timeoutMs: Number(opt('--timeout', 1500)) });
  console.log(JSON.stringify(list, null, 2));
}

try {
  if (!cmd || cmd === '-h' || cmd === '--help') {
    usage();
    process.exit(0);
  } else if (cmd === 'version' || cmd === '--version') {
    console.log(`dsh-link ${pkg.version}`);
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
  } else if (cmd === 'job') {
    await runJob();
  } else if (cmd === 'fs') {
    await runFs();
  } else if (cmd === 'info') {
    await runInfo();
  } else if (cmd === 'pull') {
    await runPull();
  } else if (cmd === 'push') {
    await runPush();
  } else if (cmd === 'unpair') {
    await runUnpair();
  } else if (cmd === 'peers') {
    runPeers();
  } else if (cmd === 'discover') {
    await runDiscover();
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
