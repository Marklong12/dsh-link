#!/usr/bin/env node
/**
 * dsh-link CLI
 *
 *   dsh-link probe [--json] [--no-su] [--bg-wait 5]         M0 十项探测
 *   dsh-link caps                                           本机能力表
 *   dsh-link serve [--port 47820] [--name pc] [--ip x]  前台启动 daemon，打印终端二维码与配对码
 *   dsh-link up / down / code / status                     后台开关与配对码
 *   dsh-link pair <host:port> --code 123456 | --payload URL | --scan  配对并保存信任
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
import { bestLanIp, lanIPv4s } from '../src/net.js';
import { qrTerminal, qrPng } from '../src/qr.js';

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
  serve [--port 47820] [--name pc] [--ip x]    前台启动，打印终端二维码 + 配对码（默认开局域网发现，--no-discovery 关闭）
  up | on [--port 47820] [--name pc]           后台启动（daemon 化），打印配对码与二维码
  down | off                                    停止后台 daemon
  code [--json] [--no-qr]                       重新显示当前配对码 / 二维码（过期自动刷新）
  status                                        查看后台 daemon 开关状态
  pair <host:port> --code 123456                配对并保存信任（也支持 --payload dshlink://...）
  pair --scan [--pick n] --code 123456          局域网扫描发现设备后直接配对（TTY 下可交互选择）
  discover [--timeout 1500]                     局域网发现对端（JSON）
  exec <host:port> --cmd "id" [--tier shell] [--bg] [--timeout ms]  向对端执行命令
  self --cmd "id" [--tier shell] [--yes]        本机执行（peer=self）
  job <host:port> <job_id> [--action status|output|kill]            后台任务
  fs <host:port> --kind ls --path / [--pattern x] [--shell shell]    文件调查
  info <host:port> [--sections core,storage]    设备画像（按节）
  pull <host:port> <remotePath> [--dest local]  从对端拉取文件（sha256 校验、断点续传）
  push <host:port> <localPath> [--dest remote]  推文件到对端
  unpair <fp|name>                              解除配对并销毁授权
  peers                                         查看信任库、地址簿与最近连接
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

const STATE = { daemon: 'daemon.json', offer: 'offer.json', qr: 'pair-qr.png', log: 'daemon.log' };

function stateDir() {
  return opt('--dir', undefined) || path.join(os.homedir(), '.dsh-link');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

async function printOffer(offer, { qr = true, qrPngPath = null } = {}) {
  console.log(`\n配对码: ${offer.code}（5 分钟内有效，一次性）`);
  console.log(`二维码载荷: ${offer.payload}`);
  if (qrPngPath) console.log(`二维码图片: ${qrPngPath}`);
  if (qr) {
    try {
      console.log(await qrTerminal(offer.payload));
    } catch {}
  }
  console.log(`另一端执行: dsh-link pair <ip:port> --code ${offer.code}`);
  console.log(`或扫码/传载荷: dsh-link pair --payload '${offer.payload}'`);
}

async function runServe() {
  const port = Number(opt('--port', 47820));
  const name = opt('--name', os.hostname());
  const dir = opt('--dir', undefined);
  const dirResolved = dir || path.join(os.homedir(), '.dsh-link');
  const childMode = has('--daemon-child');
  const discovery = !has('--no-discovery');
  const ip = opt('--ip', null) || bestLanIp();
  const qrPngPath = path.join(dirResolved, STATE.qr);
  fs.mkdirSync(dirResolved, { recursive: true });

  const rl = childMode
    ? null
    : readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });

  const daemon = new Daemon({
    dir,
    device: { name },
    askApproval: async (req) => {
      // 无交互终端（headless）一律拒绝，对应方案三（二）的桌面规则
      if (childMode || !process.stdin.isTTY) {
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
    log: (m) => (childMode ? console.error(`[daemon] ${m}`) : console.log(`[daemon] ${m}`))
  });

  const { port: actual, fp, certFp } = await daemon.start({ host: '0.0.0.0', port, discovery });
  const ips = lanIPv4s();

  let offer = await daemon.createOffer({ ip });
  const renderPng = async () => {
    try {
      await qrPng(offer.payload, qrPngPath);
    } catch {}
  };
  await renderPng();

  const writeState = () => {
    writeJsonAtomic(path.join(dirResolved, STATE.daemon), {
      pid: process.pid,
      port: actual,
      fp,
      certFp,
      name,
      host: '0.0.0.0',
      discovery,
      startedAt: new Date().toISOString()
    });
    writeJsonAtomic(path.join(dirResolved, STATE.offer), {
      code: offer.code,
      token: offer.token,
      payload: offer.payload,
      expiresAt: offer.expiresAt,
      fp,
      port: actual
    });
  };

  const rotateIfNeeded = async () => {
    if (offer && Date.now() <= offer.expiresAt && daemon.offers.has(offer.token)) return false;
    offer = await daemon.createOffer({ ip });
    await renderPng();
    if (childMode) writeState();
    return true;
  };

  if (childMode) {
    writeState();
    const tick = setInterval(() => {
      rotateIfNeeded().catch(() => {});
    }, 1000);
    const cleanup = () => {
      clearInterval(tick);
      try {
        daemon.stop();
      } catch {}
      for (const f of [STATE.daemon, STATE.offer, STATE.qr]) {
        try {
          fs.unlinkSync(path.join(dirResolved, f));
        } catch {}
      }
    };
    process.on('SIGTERM', () => {
      cleanup();
      process.exit(0);
    });
    process.on('SIGINT', () => {
      cleanup();
      process.exit(0);
    });
    // 保持进程存活，由信号退出
    await new Promise(() => {});
    return;
  }

  console.log(`\ndsh-link daemon 已启动`);
  console.log(`  设备名 : ${name}`);
  console.log(`  身份指纹: ${fp}`);
  console.log(`  证书指纹: ${certFp}`);
  console.log(`  监听   : 0.0.0.0:${actual}`);
  console.log(`  本机地址: ${ips.map((i) => `${i.ip} (${i.name})`).join(', ') || '无局域网地址'}`);
  console.log(`  载荷 IP: ${ip}${ips.length > 1 ? '（多网卡时可用 --ip 指定）' : ''}`);
  console.log(`  局域网发现: ${discovery ? '开' : '关'}`);
  const caps = await daemon.capabilities();
  console.log(`  能力   : ${Object.entries(caps.tiers || {}).map(([k, v]) => `${k}=${v.available ? '✓' : '✗'}`).join(' ')}`);

  const wantQr = has('--qr') || (!has('--no-qr') && !!process.stdout.isTTY);
  const showOffer = async (o) => {
    await printOffer(o, { qr: wantQr, qrPngPath });
    if (rl) console.log('命令: o=新配对码  p=对端列表  q=退出');
  };
  await showOffer(offer);

  if (rl) {
    rl.on('line', async (line) => {
      const c = line.trim();
      if (c === 'o') {
        offer = await daemon.createOffer({ ip });
        await renderPng();
        await showOffer(offer);
      } else if (c === 'p') {
        console.log(JSON.stringify(daemon.listPeers(), null, 2));
      } else if (c === 'q') {
        daemon.stop();
        rl.close();
        process.exit(0);
      }
    });
  }
  const keep = setInterval(async () => {
    try {
      if (await rotateIfNeeded()) {
        console.log('\n（旧配对码已过期或已使用）');
        await showOffer(offer);
      }
    } catch {}
  }, 1000);
  keep.unref?.();
}

async function printCurrentOffer(dir, { json = false, qr } = {}) {
  const daemonFile = path.join(dir, STATE.daemon);
  const offerFile = path.join(dir, STATE.offer);
  const st = readJsonFile(daemonFile);
  const usage = `dsh-link up${dir ? ` --dir ${dir}` : ''}`;
  if (st && !pidAlive(st.pid)) {
    throw Object.assign(new Error(`后台 daemon 未运行（状态文件残留），先执行：${usage}`), { code: 'E_NOT_RUNNING' });
  }
  if (!st) throw Object.assign(new Error(`没有后台 daemon 状态文件，先执行：${usage}`), { code: 'E_NOT_RUNNING' });
  let offer = readJsonFile(offerFile);
  for (let i = 0; i < 48 && (!offer || Date.now() > offer.expiresAt); i++) {
    await sleep(150);
    offer = readJsonFile(offerFile);
  }
  if (!offer) throw Object.assign(new Error('没有可用的配对码，查看日志：' + path.join(dir, STATE.log)), { code: 'E_NOT_RUNNING' });
  const qrPngPath = path.join(dir, STATE.qr);
  if (json) {
    console.log(JSON.stringify({ daemon: st, offer, qr_png: fs.existsSync(qrPngPath) ? qrPngPath : null }, null, 2));
    return offer;
  }
  const useQr = qr ?? (has('--qr') || (!has('--no-qr') && !!process.stdout.isTTY));
  await printOffer(offer, { qr: useQr, qrPngPath: fs.existsSync(qrPngPath) ? qrPngPath : null });
  return offer;
}

async function runUp() {
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true });
  const daemonFile = path.join(dir, STATE.daemon);
  const logFile = path.join(dir, STATE.log);
  const cur = readJsonFile(daemonFile);
  if (cur && pidAlive(cur.pid)) {
    if (has('--json')) {
      await printCurrentOffer(dir, { json: true });
    } else {
      console.log(`dsh-link 已在运行：pid=${cur.pid} port=${cur.port} 指纹=${cur.fp}`);
      await printCurrentOffer(dir);
    }
    return;
  }
  const childArgs = [fileURLToPath(import.meta.url), 'serve', '--daemon-child'];
  if (has('--port')) childArgs.push('--port', String(Number(opt('--port', 47820))));
  if (has('--name')) childArgs.push('--name', String(opt('--name', os.hostname())));
  if (has('--dir')) childArgs.push('--dir', dir);
  if (has('--ip')) childArgs.push('--ip', String(opt('--ip', bestLanIp())));
  if (has('--no-discovery')) childArgs.push('--no-discovery');
  const logFd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    cwd: process.cwd(),
    env: process.env
  });
  child.unref();
  try {
    fs.closeSync(logFd);
  } catch {}

  let state = null;
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    const st = readJsonFile(daemonFile);
    if (st && st.pid === child.pid && pidAlive(st.pid)) {
      state = st;
      break;
    }
    if (!pidAlive(child.pid)) {
      let tail = '';
      try {
        tail = fs.readFileSync(logFile, 'utf8').split('\n').slice(-10).join('\n');
      } catch {}
      throw Object.assign(new Error(`后台启动失败（端口被占用或依赖缺失），日志 ${logFile}\n${tail}`), { code: 'E_START_FAILED' });
    }
  }
  if (!state) throw Object.assign(new Error(`后台启动超时，查看日志 ${logFile}`), { code: 'E_START_FAILED' });
  if (has('--json')) {
    await printCurrentOffer(dir, { json: true });
    return;
  }
  console.log(
    `dsh-link 已在后台启动：pid=${state.pid} port=${state.port} 指纹=${state.fp}` +
      `${state.discovery ? '（局域网发现已开）' : '（局域网发现已关）'}`
  );
  console.log(`日志: ${logFile}    停止: dsh-link down${has('--dir') ? ` --dir ${dir}` : ''}`);
  await printCurrentOffer(dir);
}

async function runDown() {
  const dir = stateDir();
  const daemonFile = path.join(dir, STATE.daemon);
  const st = readJsonFile(daemonFile);
  if (!st || !pidAlive(st.pid)) {
    for (const f of [STATE.daemon, STATE.offer]) {
      try {
        fs.unlinkSync(path.join(dir, f));
      } catch {}
    }
    console.log('后台 daemon 未在运行');
    return;
  }
  try {
    process.kill(st.pid, 'SIGTERM');
  } catch {}
  for (let i = 0; i < 50 && pidAlive(st.pid); i++) await sleep(100);
  if (pidAlive(st.pid)) {
    try {
      process.kill(st.pid, 'SIGKILL');
    } catch {}
  }
  for (const f of [STATE.daemon, STATE.offer, STATE.qr]) {
    try {
      fs.unlinkSync(path.join(dir, f));
    } catch {}
  }
  console.log(`已停止后台 daemon（pid=${st.pid}）`);
}

async function runCode() {
  const dir = stateDir();
  await printCurrentOffer(dir, { json: has('--json') });
}

async function runStatus() {
  const dir = stateDir();
  const st = readJsonFile(path.join(dir, STATE.daemon));
  const alive = !!(st && pidAlive(st.pid));
  const out = {
    running: alive,
    pid: alive ? st.pid : null,
    port: alive ? st.port : null,
    fp: alive ? st.fp : null,
    discovery: alive ? !!st.discovery : false,
    dir
  };
  if (has('--json')) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(
    alive
      ? `运行中 pid=${st.pid} port=${st.port} 指纹=${st.fp} 发现=${st.discovery ? '开' : '关'} 目录=${dir}`
      : `未在运行（目录=${dir}）`
  );
}

function askLine(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => {
      rl.close();
      resolve(String(ans || '').trim());
    });
  });
}

async function runPair() {
  const payload = opt('--payload', null);
  const first = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
  const daemon = await makeClientDaemon();
  const tty = !!process.stdin.isTTY;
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
    let host = null;
    let port = 47820;
    let expectedFp = opt('--fp', null);
    let code = opt('--code', null);
    const wantScan = has('--scan') || (!first && tty);
    if (wantScan) {
      const timeout = Number(opt('--timeout', 1500));
      console.log(`正在局域网扫描 dsh-link 设备（${timeout}ms）...`);
      const found = await browse({ timeoutMs: timeout });
      if (!found.length) {
        throw Object.assign(new Error('局域网没发现 dsh-link 设备（确认对端已 serve / up 且开启局域网发现）'), { code: 'E_DISCOVERY_EMPTY' });
      }
      found.forEach((f, i) => {
        console.log(`  ${i + 1}. ${f.name}  ${f.platform || '?'}  ${f.address}:${f.port}  fp=${String(f.fp).slice(0, 12)}…`);
      });
      let pick = null;
      if (has('--pick')) {
        const v = String(opt('--pick', ''));
        if (/^\d+$/.test(v)) pick = found[Number(v) - 1];
        else pick = found.find((f) => f.name === v || f.fp === v || String(f.fp).startsWith(v) || `${f.address}:${f.port}` === v);
        if (!pick) throw Object.assign(new Error(`--pick ${v} 没匹配到设备`), { code: 'E_USAGE' });
      } else if (found.length === 1) {
        pick = found[0];
      } else if (tty) {
        const ans = await askLine(`选择设备序号 [1-${found.length}]: `);
        pick = found[Number(ans) - 1];
        if (!pick) throw Object.assign(new Error('序号无效'), { code: 'E_USAGE' });
      } else {
        throw Object.assign(new Error(`发现 ${found.length} 台设备，请用 --pick 指定序号`), { code: 'E_USAGE' });
      }
      host = pick.address;
      port = pick.port;
      expectedFp = expectedFp || pick.fp;
      if (!code && !tty) throw Object.assign(new Error('缺少 --code（对端屏幕上显示的 6 位配对码）'), { code: 'E_USAGE' });
      if (!code) code = await askLine(`输入 ${pick.name} 屏幕上的 6 位配对码: `);
      if (!/^\d{6}$/.test(code)) throw Object.assign(new Error('配对码应为 6 位数字'), { code: 'E_USAGE' });
    } else if (first) {
      ({ host, port } = parseHostPort(first));
    } else {
      throw Object.assign(new Error('用法: dsh-link pair <host:port> --code 123456 | --payload dshlink://... | --scan'), { code: 'E_USAGE' });
    }
    res = await daemon.connectTo({ host, port, code, token: opt('--token', null), expectedFp });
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
  } else if (cmd === 'up' || cmd === 'on') {
    await runUp();
  } else if (cmd === 'down' || cmd === 'off') {
    await runDown();
  } else if (cmd === 'code') {
    await runCode();
  } else if (cmd === 'status') {
    await runStatus();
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
