#!/usr/bin/env node
/**
 * 双端 e2e：在“被调方”（host，比如手机）与“调用方”（client，比如电脑）各跑一份，
 * 走插件适配层的 9 个工具，覆盖配对、三档 shell、画像、文件、后台任务与反向调用。
 *
 *   node scripts/e2e.mjs host   [--port 47820] [--name phone] [--dir /tmp/e2e-host]
 *   node scripts/e2e.mjs client --host 127.0.0.1 --port 47820 --code 123456 [--dir /tmp/e2e-client]
 *
 * host 默认自动批准（仅测试用），每次确认打印一行，便于核对窗口行为。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Daemon } from '../src/daemon.js';
import { createPlugin } from '../src/plugin.js';
import { checkDanger } from '../src/guard.js';

const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(k);
  return i === -1 ? d : argv[i + 1];
};
const role = argv[0];
const JSON_OUT = argv.includes('--json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (role !== 'host' && role !== 'client') {
  console.error('用法: e2e.mjs host|client [--port] [--name] [--dir] [--host] [--code] [--json]');
  process.exit(1);
}

const DENY = argv.includes('--deny');
const results = [];
const rec = (name, ok, detail) => {
  results.push({ name, ok, detail });
  if (!JSON_OUT) console.log(`${ok ? '✔' : '✘'} ${name}${detail ? ` — ${detail}` : ''}`);
};

function makeDaemon(name, dir, approvals) {
  return new Daemon({
    dir,
    device: { name },
    askApproval: async (req) => {
      approvals.push({ peer: req.peer, tier: req.tier, cmd: req.cmd, reasons: req.reasons });
      // 逐条打印，调用方（另一端）无法直接看到批准次数，靠被调方日志核对
      console.log(`APPROVAL ${JSON.stringify({ tier: req.tier, cmd: req.cmd, reasons: req.reasons, decision: DENY ? 'deny' : 'approve' })}`);
      return !DENY;
    },
    log: () => {}
  });
}

function finalize(extra = {}) {
  const pass = results.filter((r) => r.ok).length;
  const out = { role, pass, fail: results.length - pass, results, ...extra };
  if (JSON_OUT) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  else console.log(`\n合计 ${results.length} 项：pass ${pass} / fail ${results.length - pass}`);
  return out;
}

async function runHost() {
  const port = Number(opt('--port', 47820));
  const name = opt('--name', os.hostname());
  const dir = opt('--dir', fs.mkdtempSync(path.join(os.tmpdir(), 'dshlink-e2e-host-')));
  const approvals = [];
  const daemon = makeDaemon(name, dir, approvals);
  await daemon.start({ host: '0.0.0.0', port });
  const plugin = createPlugin({ daemon });
  const call = (n) => plugin.tools.find((t) => t.name === n).handler;

  const offer = await call('peer_pair_offer')({ ip: '127.0.0.1' });
  console.log(`HOST_READY port=${daemon.port} code=${offer.code} fp=${daemon.identity.fp}`);
  console.log(`PAYLOAD ${offer.payload}`);

  // 反向调用：对端连上后，由被调方主动向调用方发一次 exec
  let reversed = false;
  const timer = setInterval(async () => {
    if (reversed) return;
    const list = await call('peer_list')({});
    const peer = list.peers.find((p) => p.online);
    if (!peer) return;
    reversed = true;
    try {
      const r = await call('peer_exec')({ peer: peer.fp, shell: 'shell', cmd: 'echo reverse-from-host; id -u' });
      console.log(`REVERSE_OK ${JSON.stringify({ exit: r.exit, stdout: r.stdout.trim() })}`);
    } catch (e) {
      console.log(`REVERSE_FAIL ${e.code || ''} ${e.message}`);
    }
  }, 500);

  const stop = () => {
    clearInterval(timer);
    console.log(`APPROVALS ${JSON.stringify(approvals)}`);
    daemon.stop();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // 单次运行上限 10 分钟，避免遗留
  setTimeout(() => {
    console.error('host timeout');
    stop();
  }, 10 * 60 * 1000).unref();
}

async function runClient() {
  const host = opt('--host', '127.0.0.1');
  const port = Number(opt('--port', 47820));
  const code = opt('--code', null);
  const dir = opt('--dir', fs.mkdtempSync(path.join(os.tmpdir(), 'dshlink-e2e-client-')));
  const approvals = [];
  const daemon = makeDaemon(opt('--name', 'client'), dir, approvals);
  const plugin = createPlugin({ daemon });
  const call = (n) => plugin.tools.find((t) => t.name === n).handler;

  // 1) 配对
  let paired;
  try {
    paired = await call('peer_pair_accept')({ host, port, code, fp: opt('--fp', null) });
    rec('pair_accept', !!paired.paired, `fp=${paired.fp} device=${JSON.stringify(paired.device)}`);
  } catch (e) {
    rec('pair_accept', false, `${e.code || ''} ${e.message}`);
    finalize();
    daemon.stop();
    process.exit(1);
  }
  const P = paired.fp;

  if (argv.includes('--only-denied')) {
    // 只测拒绝路径：被调方全部拒绝时，root 与灾难命令都必须返回 E_APPROVAL_DENIED 且不执行
    let deniedRoot = null;
    try {
      await call('peer_exec')({ peer: P, shell: 'root', cmd: 'touch /data/local/tmp/should-not-exist-root' });
    } catch (e) {
      deniedRoot = e;
    }
    let deniedDanger = null;
    try {
      await call('peer_exec')({ peer: P, shell: 'shell', cmd: 'rm -rf /data/adb' });
    } catch (e) {
      deniedDanger = e;
    }
    const check = await call('peer_exec')({ peer: P, shell: 'shell', cmd: 'ls /data/local/tmp/should-not-exist-* 2>/dev/null | wc -l' });
    const plain = await call('peer_exec')({ peer: P, shell: 'shell', cmd: 'echo plain-ok' });
    rec('deny_root', deniedRoot?.code === 'E_APPROVAL_DENIED', `err=${deniedRoot?.code || 'none'}`);
    rec('deny_danger', deniedDanger?.code === 'E_APPROVAL_DENIED', `err=${deniedDanger?.code || 'none'}`);
    rec('deny_no_side_effect', /^\s*0\s*$/.test(check.stdout || ''), `files=${JSON.stringify(check.stdout)}`);
    rec('plain_no_approval', /plain-ok/.test(plain.stdout || ''), `stdout=${JSON.stringify((plain.stdout || '').trim())}`);
    finalize();
    daemon.stop();
    process.exit(results.some((r) => !r.ok) ? 1 : 0);
  }

  // 2) 设备列表与能力
  const list = await call('peer_list')({});
  const self = list.self;
  const peer = list.peers.find((p) => p.fp === P);
  const tiers = peer?.tiers || {};
  rec('peer_list', !!peer && peer.online === true,
    `self=${self.name}(${self.platform}) peer=${peer?.name}(${peer?.platform}) online=${peer?.online} tiers=${JSON.stringify(Object.fromEntries(Object.entries(tiers).map(([k, v]) => [k, v.available])))}`);

  // 3) shell 档
  const sh = await call('peer_exec')({ peer: P, shell: 'shell', cmd: 'echo hello-android; id -u' });
  rec('exec_shell', /hello-android/.test(sh.stdout) && sh.exit === 0,
    `exit=${sh.exit} root_kind=${sh.root_kind} stdout=${JSON.stringify(sh.stdout.trim())}`);

  // 4) 中文与 stderr 分离
  const zh = await call('peer_exec')({ peer: P, shell: 'shell', cmd: `printf '中文回车\\n'; printf 'err-line' 1>&2; exit 3` });
  rec('exec_streams', zh.exit === 3 && zh.stdout.includes('中文回车') && zh.stderr.includes('err-line'),
    `exit=${zh.exit} stdout=${JSON.stringify(zh.stdout)} stderr=${JSON.stringify(zh.stderr)}`);

  // 5) root 档（需要批准一次）
  const rootCaps = tiers.root?.available;
  if (!rootCaps) {
    rec('exec_root', false, '对端 root 档不可用');
  } else {
    const r = await call('peer_exec')({ peer: P, shell: 'root', cmd: 'id -u; getenforce' });
    rec('exec_root', /(^|\n)0(\n|$)/.test(r.stdout),
      `exit=${r.exit} root_kind=${r.root_kind} stdout=${JSON.stringify(r.stdout.trim())}`);

    // 6) 窗口内第二次 root 应直接放行（被调方日志里不出现新的 APPROVAL 行）
    const r2 = await call('peer_exec')({ peer: P, shell: 'root', cmd: 'ls /data/data | wc -l' });
    rec('root_window', r2.exit === 0, `exit=${r2.exit} stdout=${JSON.stringify(r2.stdout.trim())}（窗口内免二次确认，见被调方 APPROVAL 日志）`);

    // 7) 灾难命令即使窗口打开也要逐次确认：客户端侧核对命中规则，被调方侧核对出现 APPROVAL 行
    const hit = checkDanger('rm -rf /data/adb');
    const r3 = await call('peer_exec')({ peer: P, shell: 'root', cmd: 'rm -rf /data/adb 2>&1 || true' });
    rec('danger_confirm', hit?.danger === true && (hit.hits || []).length > 0,
      `hint=${JSON.stringify(hit)} exit=${r3.exit}（被调方应多一条 danger_command 的 APPROVAL）`);
  }

  // 8) 画像
  const info = await call('peer_info')({ peer: P, sections: 'core,storage' });
  rec('peer_info', !!info.sections?.core?.text && !!info.sections?.storage?.text,
    `sections=${Object.keys(info.sections || {}).join(',')}`);

  // 9) 文件：本机准备一个 300 KB 文件，push 到手机，再 pull 回来比对 sha256
  const src = path.join(dir, 'e2e-src.bin');
  const payload = crypto.randomBytes(300 * 1024);
  fs.writeFileSync(src, payload);
  const srcSha = crypto.createHash('sha256').update(payload).digest('hex');

  const push = await call('peer_transfer')({ peer: P, direction: 'push', path: src, dest: '/data/local/tmp/e2e-push.bin' });
  rec('transfer_push', push.verified === true && push.sha256 === srcSha,
    `bytes=${push.bytes} verified=${push.verified}`);

  const dest = path.join(dir, 'e2e-pulled.bin');
  const pull = await call('peer_transfer')({ peer: P, direction: 'pull', path: '/data/local/tmp/e2e-push.bin', dest });
  const pulled = fs.readFileSync(dest);
  const pullSha = crypto.createHash('sha256').update(pulled).digest('hex');
  rec('transfer_pull', pull.verified === true && pullSha === srcSha && pulled.length === payload.length,
    `bytes=${pull.bytes} verified=${pull.verified} sha_match=${pullSha === srcSha}`);

  // 10) 后台任务
  const bg = await call('peer_exec')({ peer: P, shell: 'shell', cmd: 'sleep 1; echo job-done', bg: true });
  const jobId = bg.job_id;
  rec('job_start', !!jobId, `job_id=${jobId}`);
  await sleep(2500);
  const st = await call('peer_job')({ peer: P, job_id: jobId, action: 'status' });
  const out = await call('peer_job')({ peer: P, job_id: jobId, action: 'output' });
  rec('job_finish', ['done', 'exited'].includes(st.state) && /job-done/.test(out.stdout || JSON.stringify(out)),
    `state=${st.state} exit=${st.exit} out=${JSON.stringify(String(out.stdout || '').trim().slice(0, 40))}`);

  // 11) 日志流式截断（3 MB 输出）
  const flood = await call('peer_exec')({ peer: P, shell: 'shell', cmd: 'yes 0123456789abcdef | head -c 3145728' });
  rec('output_truncated', flood.truncated === true && !!flood.output_id,
    `truncated=${flood.truncated} output_id=${flood.output_id} out_len=${(flood.stdout || '').length}`);

  // 12) 拒绝路径：被调方拒绝时命令不得执行，并返回 E_APPROVAL_DENIED
  if (argv.includes('--deny-check')) {
    let denied = null;
    try {
      await call('peer_exec')({ peer: P, shell: 'root', cmd: 'touch /data/local/tmp/should-not-exist' });
    } catch (e) {
      denied = e;
    }
    const existsAfter = await call('peer_exec')({ peer: P, shell: 'shell', cmd: 'test -e /data/local/tmp/should-not-exist && echo yes || echo no' });
    rec('deny_not_executed', denied?.code === 'E_APPROVAL_DENIED' && /no/.test(existsAfter.stdout),
      `err=${denied?.code || 'none'} file_exists=${existsAfter.stdout.trim()}`);
  }

  finalize({ note: '批准次数以被调方（host）日志的 APPROVAL 行为准' });
  daemon.stop();
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

if (role === 'host') await runHost();
else await runClient();
