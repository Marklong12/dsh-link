#!/usr/bin/env node
/**
 * dsh-link M0 探测脚本（方案第九章 10 项）。
 * 在手机内置 Linux 与桌面端各跑一次，输出能力矩阵；任何一项不通过按第八章兜底。
 *
 * 用法：
 *   node scripts/probe.mjs            人类可读输出
 *   node scripts/probe.mjs --json     机器可读 JSON
 *   node scripts/probe.mjs --bg-wait 5 --timeout 8000
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectPlatform, runProcess, probeCapabilities, tierCommand } from '../src/exec/tiers.js';

const argv = process.argv.slice(2);
const flag = (name, def) => {
  const i = argv.indexOf(name);
  return i === -1 ? def : argv[i + 1];
};
const JSON_OUT = argv.includes('--json');
const NO_SU = argv.includes('--no-su');
const BG_WAIT_S = Number(flag('--bg-wait', 5));
const TIMEOUT = Number(flag('--timeout', 8000));

const checks = [];
const add = (id, title, status, detail, extra) => checks.push({ id, title, status, detail, ...(extra ? { extra } : {}) });

const platform = detectPlatform();
const isAndroid = platform.kind.startsWith('android');
const isWin = platform.kind === 'win32';

async function item1_runtime() {
  const node = process.versions.node;
  const major = Number(node.split('.')[0]);
  let npm = '';
  const npmProbe = await runProcess('npm', ['-v'], { timeoutMs: TIMEOUT });
  npm = npmProbe.exit === 0 ? npmProbe.stdout.trim() : '';
  const canWrite = (() => {
    try {
      const dir = path.join(os.tmpdir(), `dshlink-probe-${process.pid}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'x'), 'ok');
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  })();

  // 后台常驻：spawn 一个 detached 子进程，等待后看是否还活着
  let bgOk = null;
  if (!isWin) {
    const { spawn } = await import('node:child_process');
    const det = spawn(process.execPath, ['-e', `setTimeout(()=>{}, ${(BG_WAIT_S + 3) * 1000})`], { detached: true, stdio: 'ignore' });
    det.unref();
    await new Promise((r) => setTimeout(r, BG_WAIT_S * 1000));
    try {
      process.kill(det.pid, 0);
      bgOk = true;
      try {
        process.kill(-det.pid, 'SIGKILL');
      } catch {
        process.kill(det.pid, 'SIGKILL');
      }
    } catch {
      bgOk = false;
    }
  }

  const nodes = [];
  if (major < 20) nodes.push(`Node ${node} 低于 20`);
  if (isAndroid && !npm) nodes.push('npm 不可用');
  if (!canWrite) nodes.push('临时目录不可写');
  if (bgOk === false) nodes.push(`后台进程 ${BG_WAIT_S}s 内被回收`);

  add('runtime', 'Node 与常驻', nodes.length ? 'fail' : 'pass',
    `Node ${node}，npm ${npm || '不可用'}，临时目录可写=${canWrite}，后台存活 ${BG_WAIT_S}s=${bgOk}`,
    { node, npm, bgAlive: bgOk });
}

async function item2_su() {
  if (!isAndroid) {
    add('su', '手机 su 通道', 'skip', '非 Android/proot 环境，跳过');
    return;
  }
  if (NO_SU) {
    add('su', '手机 su 通道', 'info', '已按 --no-su 跳过；正式探测需在手机上允许 Magisk 授权');
    return;
  }
  const candidates = ['su', '/system/bin/su', '/system/xbin/su', '/sbin/su'].filter((p) => p === 'su' || fs.existsSync(p));
  const tried = [];
  let hit = null;
  for (const bin of candidates) {
    for (const args of [['-c', 'id'], ['--mount-master', '-c', 'id']]) {
      const r = await runProcess(bin, args, { timeoutMs: TIMEOUT });
      const ok = r.exit === 0 && /uid=0/.test(r.stdout || '');
      tried.push({ bin, args: args.join(' '), ok, stdout: (r.stdout || '').trim().slice(0, 80), stderr: (r.stderr || '').trim().slice(0, 80) });
      if (ok) {
        hit = { bin, args };
        break;
      }
    }
    if (hit) break;
  }
  add('su', '手机 su 通道', hit ? 'pass' : 'fail',
    hit ? `可用：${hit.bin} ${hit.args.join(' ')}` : '所有 su 候选均未返回 uid=0；按方案走 adb 代理兜底',
    { tried });
}

async function item3_files() {
  if (!isAndroid) {
    add('files', '两套根目录可见性', 'skip', '非 Android，跳过');
    return;
  }
  const r = await runProcess('su', ['-c', 'ls /data/data >/dev/null 2>&1 && echo data_ok; ls /data/adb >/dev/null 2>&1 && echo adb_ok; echo mount=$(wc -l < /proc/self/mountinfo)'], { timeoutMs: TIMEOUT });
  const out = r.stdout || '';
  const dataOk = /data_ok/.test(out);
  const adbOk = /adb_ok/.test(out);
  add('files', '两套根目录可见性', dataOk && adbOk ? 'pass' : dataOk ? 'warn' : 'fail',
    `/data/data 可读=${dataOk}，/data/adb 可读=${adbOk}，${out.trim()}`,
    { dataOk, adbOk });
}

async function item4_output() {
  const cmd = `printf '中文\\n'; printf 'err-line' 1>&2; printf '\\000\\001\\377'; exit 7`;
  const spec = tierCommand(platform, isAndroid ? 'shell' : 'linux', cmd);
  if (spec.unavailable) {
    add('output', '输出回传', 'fail', spec.unavailable);
    return;
  }
  const r = await runProcess(spec.file, spec.args, { timeoutMs: TIMEOUT });
  const out = r.stdout || '';
  const err = r.stderr || '';
  const chineseOk = out.includes('中文');
  const sepOk = out.includes('err-line') === false && err.includes('err-line');
  const exitOk = r.exit === 7;
  const binOk = out.length >= '中文\n'.length + 3;
  const pass = chineseOk && sepOk && exitOk && binOk;
  add('output', '输出回传', pass ? 'pass' : 'fail',
    `中文=${chineseOk}，stdout/stderr 分离=${sepOk}，退出码=${r.exit}（期望 7），二进制可回传=${binOk}`,
    { exit: r.exit, stdout: JSON.stringify(r.stdout), stderr: JSON.stringify(r.stderr) });
}

async function item5_loading() {
  const hints = [];
  const envHits = Object.keys(process.env).filter((k) => /^(DSH|DSHGO|DEEPSEEK)/i.test(k));
  if (envHits.length) hints.push(`环境变量 ${envHits.join(',')}`);
  const candidates = [
    path.join(os.homedir(), '.dsh'),
    path.join(os.homedir(), '.dshgo'),
    '/data/data/com.dsh.go/files'
  ];
  for (const c of candidates) if (fs.existsSync(c)) hints.push(`发现 ${c}`);
  add('loading', '插件加载方式', 'info',
    isAndroid
      ? '需在 DSH Go 内确认是否有插件入口或手动安装路径；脚本只做环境探测，结论需人工判断（未发现插件入口不代表不存在）'
      : '桌面端作为 DSH 插件加载；手机端加载方式需在 DSH Go 实测',
    { envHints: hints, candidates: candidates.filter((c) => fs.existsSync(c)) });
}

async function item6_keepalive() {
  add('keepalive', '锁屏/切后台反向保活', 'info',
    isAndroid
      ? '需人工验证：手机锁屏 10 分钟后，从电脑向手机发一条 peer_exec 能否返回；脚本无法代为观察'
      : '桌面端无 Doze 限制，跳过',
    { auto: false });
}

async function item7_desktopPriv() {
  if (isAndroid) {
    add('desktop_priv', '桌面端提权能力', 'skip', '在手机上跑探测，跳过桌面项');
    return;
  }
  if (isWin) {
    const caps = await probeCapabilities({ platform });
    const wsl = caps.caps.tiers.linux.available;
    const ps = caps.caps.tiers.shell.available;
    add('desktop_priv', '桌面端提权能力', wsl || ps ? 'pass' : 'fail',
      `WSL=${wsl}，PowerShell=${ps}，root 档=不可用（Windows 设计如此）`,
      caps.caps);
    return;
  }
  const sudo = await runProcess('sudo', ['-n', 'true'], { timeoutMs: TIMEOUT });
  const sudoOk = sudo.exit === 0;
  const bash = fs.existsSync('/bin/bash') || fs.existsSync('/usr/local/bin/bash') || fs.existsSync('/opt/homebrew/bin/bash');
  add('desktop_priv', '桌面端提权能力', sudoOk && bash ? 'pass' : 'warn',
    `sudo -n=${sudoOk}，bash=${bash}；不可用时 root 档标记为不可用并退回 shell 档`,
    { sudoNopass: sudoOk, bash });
}

async function item8_windows() {
  if (!isWin) {
    add('windows', 'Windows 编码与路径', 'skip', '非 Windows，跳过');
    return;
  }
  const ps = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new();$OutputEncoding=[System.Text.UTF8Encoding]::new();Write-Output "中文"'], { timeoutMs: TIMEOUT });
  const utf8Ok = (ps.stdout || '').includes('中文');
  const wsl = await runProcess('wsl.exe', ['--', 'bash', '-lc', 'wslpath -w /mnt/c'], { timeoutMs: TIMEOUT });
  const wslOk = wsl.exit === 0;
  add('windows', 'Windows 编码与路径', utf8Ok && wslOk ? 'pass' : 'warn',
    `PowerShell 强制 UTF-8 后中文正常=${utf8Ok}，WSL 路径换算=${wslOk}${wslOk ? `（${(wsl.stdout || '').trim()}）` : ''}`);
}

async function item9_scan() {
  add('scan', '扫码能力', 'info',
    '需在 DSH Go 内确认是否有扫码入口；没有则以手输 IP 与 6 位码为默认路径（配对协议相同）');
}

async function item10_lockscreen() {
  if (!isAndroid) {
    add('lockscreen', '锁屏检测与后台确认', 'skip', '非 Android，跳过');
    return;
  }
  const r = await runProcess('/system/bin/sh', ['-c',
    'dumpsys power 2>/dev/null | grep -m1 mWakefulness; dumpsys window 2>/dev/null | grep -m1 -i "mDreamingLockscreen\\|mShowingLockscreen\\|isStatusBarKeyguard"'], { timeoutMs: TIMEOUT });
  const out = (r.stdout || '').trim();
  add('lockscreen', '锁屏检测与后台确认', out ? 'info' : 'warn',
    out
      ? `系统侧可读到锁屏/唤醒状态：${out.replace(/\n/g, ' | ')}；但插件能否拿到锁屏状态并在后台弹确认 UI，取决于 DSH Go 暴露的接口，需人工确认`
      : '读不到锁屏状态；按方案退化为“仅前台解锁时接受 root 请求，其余返回 E_APPROVAL_DENIED”',
    { dumpsys: out });
}

await item1_runtime();
await item2_su();
await item3_files();
await item4_output();
await item5_loading();
await item6_keepalive();
await item7_desktopPriv();
await item8_windows();
await item9_scan();
await item10_lockscreen();

const summary = {
  generatedAt: new Date().toISOString(),
  platform,
  checks
};

if (JSON_OUT) {
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
} else {
  const mark = { pass: '✔', fail: '✘', warn: '!', info: 'i', skip: '-' };
  console.log(`\ndsh-link M0 探测 · 平台 ${platform.kind}（root_kind=${platform.root_kind}）\n`);
  for (const c of checks) {
    console.log(`${mark[c.status] || '?'} [${c.id}] ${c.title}\n    ${c.status.toUpperCase()}  ${c.detail}`);
  }
  const n = (s) => checks.filter((c) => c.status === s).length;
  console.log(`\n合计 ${checks.length} 项：pass ${n('pass')} / fail ${n('fail')} / warn ${n('warn')} / info ${n('info')} / skip ${n('skip')}`);
}

const failed = checks.filter((c) => c.status === 'fail');
process.exitCode = failed.length ? 2 : 0;
