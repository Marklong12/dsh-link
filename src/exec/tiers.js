/**
 * 执行层：平台识别、三档能力表、命令执行（方案第三章）。
 * 手机：linux（proot bash）/ shell（/system/bin/sh，uid 2000）/ root（su -c）
 * 桌面：Linux 与 macOS 走 bash -lc、/bin/sh -c、sudo -n /bin/bash -c；
 *      Windows 走 wsl.exe 与 powershell，root 档不可用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { LinkError } from '../errors.js';
import { LIMITS } from '../protocol.js';

const exists = (p) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * 是否运行在 proot（或 tawcroot）里：Termux 的 $PREFIX、进程映射里的 libproot，
 * 或 TracerPid 指向 proot/tawcroot —— DSH Go 的引擎就跑在 proot Ubuntu 里，
 * 它对外显示 uid=0 但只是 proot 的假 root。
 */
export function isProotEnv(env = process.env) {
  if (env.PREFIX) return true;
  try {
    if (/proot|tawcroot/i.test(fs.readFileSync('/proc/self/maps', 'utf8').slice(0, 200000))) return true;
  } catch {}
  try {
    const st = fs.readFileSync('/proc/self/status', 'utf8');
    const m = /TracerPid:\s*(\d+)/.exec(st);
    if (m && Number(m[1]) > 0) {
      const pid = m[1];
      let name = '';
      try {
        name += fs.readFileSync(`/proc/${pid}/comm`, 'utf8');
      } catch {}
      try {
        name += ' ' + fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      } catch {}
      if (/proot|tawcroot/i.test(name)) return true;
    }
  } catch {}
  return false;
}

export function detectPlatform(env = process.env) {
  if (process.platform === 'win32') return { kind: 'win32', root_kind: 'host', isDesktop: true, isWindows: true };
  if (process.platform === 'darwin') return { kind: 'darwin', root_kind: 'host', isDesktop: true };
  const android = exists('/system/bin/sh') || exists('/system/bin/app_process');
  const proot = isProotEnv(env);
  // DSH Go（手机端宿主）会把自己的 rootfs 路径和 direct 标记传给引擎
  const runtimeRoot = env.DSH_GO_RUNTIME_ROOT || null;
  const dshGo = !!(env.DSH_GO_RUNTIME_ROOT || env.DSH_GO_DIRECT_MAIN);
  const base = { proot, dshGo, runtimeRoot };
  if (android) {
    return { kind: proot ? 'android-proot' : 'android', root_kind: 'android', isDesktop: false, ...base };
  }
  if (proot) return { kind: 'linux', root_kind: 'proot', isDesktop: false, ...base };
  return { kind: 'linux', root_kind: 'host', isDesktop: true, ...base };
}

/** 最小执行器：给能力探测与真实调用共用，带超时与进程组终止 */
export function runProcess(file, args, opts = {}) {
  const {
    cwd,
    env,
    timeoutMs = LIMITS.DEFAULT_TIMEOUT_MS,
    maxBytes = LIMITS.OUT_MAX_BYTES,
    input,
    keepAll = false,
    keepCap = 32 * 1024 * 1024
  } = opts;

  return new Promise((resolve) => {
    const start = Date.now();
    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env: { ...process.env, ...env },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (e) {
      resolve({ exit: null, signal: null, stdout: '', stderr: '', truncated: false, durationMs: 0, spawnError: String(e.message || e) });
      return;
    }

    const out = [];
    let outLen = 0;
    let errLen = 0;
    let truncated = false;
    let timedOut = false;
    const errBuf = [];
    const fullOut = [];
    const fullErr = [];
    let fullOutLen = 0;
    let fullErrLen = 0;

    const push = (target, chunk) => {
      if (keepAll) {
        if (target === 'out' && fullOutLen < keepCap) {
          const piece = chunk.subarray(0, keepCap - fullOutLen);
          fullOut.push(piece);
          fullOutLen += piece.length;
        } else if (target === 'err' && fullErrLen < keepCap) {
          const piece = chunk.subarray(0, keepCap - fullErrLen);
          fullErr.push(piece);
          fullErrLen += piece.length;
        }
      }
      const len = target === 'out' ? outLen : errLen;
      if (len >= maxBytes) {
        truncated = true;
        return;
      }
      const room = maxBytes - len;
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (chunk.length > room) truncated = true;
      if (target === 'out') {
        out.push(piece);
        outLen += piece.length;
      } else {
        errBuf.push(piece);
        errLen += piece.length;
      }
    };

    child.stdout.on('data', (c) => push('out', c));
    child.stderr.on('data', (c) => push('err', c));

    const killTree = () => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({
        exit: null, signal: null, stdout: '', stderr: '', truncated: false,
        durationMs: Date.now() - start, spawnError: String(e.message || e)
      });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        exit: timedOut ? null : code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(errBuf).toString('utf8'),
        truncated,
        timedOut,
        durationMs: Date.now() - start,
        spawnError: null,
        ...(keepAll ? {
          fullStdout: Buffer.concat(fullOut).toString('utf8'),
          fullStderr: Buffer.concat(fullErr).toString('utf8'),
          fullTruncated: fullOutLen >= keepCap || fullErrLen >= keepCap
        } : {})
      });
    });

    if (input != null) {
      child.stdin?.end(input);
    }
  });
}

const ok = (r) => r && !r.spawnError && !r.timedOut && r.exit === 0;

/** 某平台某档对应的可执行文件与参数；不可用时返回 {unavailable: '原因'} */
export function tierCommand(platform, tier, cmd) {
  if (platform.kind === 'win32') {
    if (tier === 'linux') {
      if (!platform.wsl) return { unavailable: 'Windows 未安装 WSL' };
      return { file: 'wsl.exe', args: ['--', 'bash', '-lc', cmd], root_kind: 'host' };
    }
    if (tier === 'shell') {
      const prefix =
        '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new();' +
        '$OutputEncoding=[System.Text.UTF8Encoding]::new();';
      return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', prefix + cmd], root_kind: 'host' };
    }
    return { unavailable: 'Windows 没有 root 档' };
  }

  if (platform.kind === 'android' || platform.kind === 'android-proot') {
    if (tier === 'linux') {
      if (!platform.bash) return { unavailable: '未找到 bash，linux 档不可用' };
      return { file: platform.bash, args: ['-c', cmd], root_kind: 'proot' };
    }
    if (tier === 'shell') {
      // proot 里的 /system/bin/sh 仍在 proot 的根与 uid 映射下，root_kind 不能报 android
      return { file: '/system/bin/sh', args: ['-c', cmd], root_kind: platform.proot ? 'proot' : 'android' };
    }
    if (tier === 'root') {
      if (!platform.su) return { unavailable: 'su 不可用' };
      return { file: platform.su, args: suArgs(platform.suMode, cmd), root_kind: 'android' };
    }
    return { unavailable: `未知档位 ${tier}` };
  }

  // Linux / macOS 桌面
  if (tier === 'linux') {
    return { file: platform.bash || '/bin/bash', args: ['-lc', cmd], root_kind: 'host' };
  }
  if (tier === 'shell') return { file: '/bin/sh', args: ['-c', cmd], root_kind: 'host' };
  if (tier === 'root') {
    if (!platform.sudoNopass) return { unavailable: '未配置 sudo NOPASSWD' };
    return { file: 'sudo', args: ['-n', platform.bash || '/bin/bash', '-c', cmd], root_kind: 'host' };
  }
  return { unavailable: `未知档位 ${tier}` };
}

/** su 的几种调用形态：Magisk/KernelSU 支持 -c，AOSP toybox su 只接受 `su WHO COMMAND...` */
export const SU_MODES = [
  { mode: 'flag', label: 'su -c', args: (cmd) => ['-c', cmd] },
  { mode: 'mount-master', label: 'su --mount-master -c', args: (cmd) => ['--mount-master', '-c', cmd] },
  { mode: 'mount-master-short', label: 'su -M -c', args: (cmd) => ['-M', '-c', cmd] },
  { mode: 'who', label: 'su 0 /system/bin/sh -c', args: (cmd) => ['0', '/system/bin/sh', '-c', cmd] }
];

/** su 探测命令：uid 为 0 且能列 /data/data 才算真 root（proot 的假 root 列不动 /data/data） */
export const SU_PROBE_CMD = 'echo uid=$(id -u); ls /data/data >/dev/null 2>&1 && echo REALROOT';

export function suArgs(mode, cmd) {
  const m = SU_MODES.find((x) => x.mode === mode) || SU_MODES[0];
  return m.args(cmd);
}

/** 依次尝试 su 候选与调用形态，返回第一组能拿到真 root（uid=0 且 /data/data 可列）的组合 */
export async function probeSu({ candidates, timeoutMs = 8000, probe = SU_PROBE_CMD } = {}) {
  const bins = candidates || ['su', '/system/bin/su', '/system/xbin/su', '/sbin/su', '/debug_ramdisk/su', '/data/adb/ksu/bin/su'];
  const tried = [];
  for (const bin of bins) {
    const usable = bin === 'su' ? true : exists(bin);
    if (!usable) continue;
    for (const m of SU_MODES) {
      const r = await runProcess(bin, m.args(probe), { timeoutMs });
      const out = r.stdout || '';
      const uid0 = /(?:^|[\s;])uid=0(?:\s|$)/.test(out);
      const real = /REALROOT/.test(out);
      const hit = ok(r) && uid0 && real;
      tried.push({
        bin, mode: m.mode, ok: hit, uid0, fake: uid0 && !real,
        stderr: (r.stderr || '').trim().slice(0, 120),
        stdout: out.trim().slice(0, 80)
      });
      if (hit) return { bin, mode: m.mode, tried };
    }
  }
  return { bin: null, mode: null, tried };
}

function prootRootNote(res) {
  if (res.tried.some((t) => t.fake)) return 'proot 里 su 只拿到假 root（/data/data 不可读）；真 root 需 adb 代理或 DSH Go 手机工具';
  if (res.tried.length) return 'proot 内 su 候选均失败；真 root 需 adb 代理或 DSH Go 手机工具';
  return 'proot 内没有 su；真 root 需 adb 代理或 DSH Go 手机工具';
}

/**
 * 能力探测并生成能力表。probeRoot 可关掉（避免在探测阶段就触发 su/sudo 弹窗）。
 */
export async function probeCapabilities({ platform = detectPlatform(), timeoutMs = 8000 } = {}) {
  const p = { ...platform };
  const caps = { platform: p.kind, root_kind: p.root_kind, tiers: {}, notes: [] };

  if (p.kind === 'android-proot' || p.kind === 'android') {
    // linux 档只认 bash（proot 里的 /bin/bash 或 Termux 的 $PREFIX/bin/bash）；
    // 不能用 /bin/sh 兜底——Android 的 /bin 指向 /system/bin，那是 shell 档的地盘，会让两档串味
    const bash = [
      '/bin/bash',
      '/usr/bin/bash',
      process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'bash') : null
    ].filter(Boolean).find(exists);
    p.bash = bash || null;
    if (!bash) caps.notes.push('未找到 bash（proot 未就绪？），linux 档不可用，只有 shell 与 root 档');

    const suCandidates = ['su', '/system/bin/su', '/system/xbin/su', '/sbin/su'].filter((b) => b === 'su' || exists(b));
    // 只探测磁盘上存在的候选，避免 PATH 里的 su 反复触发弹窗
    const diskSu = ['/system/bin/su', '/system/xbin/su', '/sbin/su', '/debug_ramdisk/su', '/data/adb/ksu/bin/su'].filter(exists);
    const res = await probeSu({ candidates: diskSu.length ? diskSu : suCandidates, timeoutMs });
    if (res.bin) {
      p.su = res.bin;
      p.suMode = res.mode;
      caps.notes.push(`su 通道：${res.bin}（${res.mode}）`);
    } else {
      p.su = null;
      p.suMode = null;
      const fake = res.tried.filter((t) => t.fake);
      if (fake.length) {
        caps.notes.push(
          `su 返回 uid=0 但读不到 /data/data（proot 假 root 或未真正提权，${fake.map((t) => `${t.bin} ${t.mode}`).join(', ')}），root 档不可用`
        );
      } else if (res.tried.length) {
        caps.notes.push(`su 候选均失败：${res.tried.map((t) => `${t.bin} ${t.mode}`).join(', ')}`);
      }
    }

    if (p.dshGo) {
      caps.notes.push(
        `DSH Go 宿主：${p.proot ? 'proot 内置 Linux（假 root，Android 侧文件需通过手机工具或真 su）' : 'direct 模式在 Android 上运行'}${p.runtimeRoot ? `，rootfs=${p.runtimeRoot}` : ''}`
      );
    }
    if (p.proot) {
      caps.notes.push('proot 内：linux 档是 proot 根；shell 档的 /system/bin/sh 仍在 proot 里（root_kind=proot），不是 Android 侧 shell');
    }

    caps.tiers.linux = { available: !!bash, via: bash, note: 'proot 根' };
    caps.tiers.shell = exists('/system/bin/sh')
      ? {
          available: true,
          via: '/system/bin/sh',
          note: p.proot ? 'proot 内执行，root_kind=proot' : 'uid 2000，等价 adb shell'
        }
      : { available: false, via: null, note: '找不到 /system/bin/sh' };
    caps.tiers.root = {
      available: !!p.su,
      via: p.su ? `${p.su} (${p.suMode})` : null,
      note: p.su
        ? `su 形态：${p.suMode}`
        : p.proot
          ? prootRootNote(res)
          : 'su 候选均未返回 uid=0，按方案走 adb 代理兜底'
    };
  } else if (p.kind === 'win32') {
    const wsl = await runProcess('wsl.exe', ['-e', 'true'], { timeoutMs }).then((r) => !r.spawnError);
    p.wsl = wsl && wsl.exit !== undefined ? wsl.exit === 0 : wsl;
    p.wsl = !!(wsl && wsl.exit === 0);
    const ps = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { timeoutMs });
    p.bash = null;
    caps.tiers.linux = { available: p.wsl, via: 'wsl.exe -- bash -lc', note: p.wsl ? '' : '未安装 WSL 或不可用' };
    caps.tiers.shell = { available: ok(ps), via: 'powershell.exe（强制 UTF-8）', note: ok(ps) ? `PS ${ps.stdout.trim()}` : 'PowerShell 不可用' };
    caps.tiers.root = { available: false, via: null, note: 'Windows 没有 root 档' };
  } else {
    const bash = ['/bin/bash', '/usr/local/bin/bash', '/opt/homebrew/bin/bash'].find(exists);
    p.bash = bash || null;
    caps.tiers.linux = { available: !!bash, via: bash ? `${bash} -lc` : null, note: '' };
    caps.tiers.shell = { available: exists('/bin/sh'), via: '/bin/sh -c', note: '' };
    const sudoTest = await runProcess('sudo', ['-n', 'true'], { timeoutMs });
    p.sudoNopass = ok(sudoTest);
    caps.tiers.root = {
      available: p.sudoNopass && !!bash,
      via: p.sudoNopass && bash ? `sudo -n ${bash} -c` : null,
      note: p.sudoNopass ? '' : '未配置 sudo NOPASSWD'
    };
  }

  return { platform: p, caps };
}

/** 执行一次命令，返回结构化结果；不负责审批与落盘（由上层服务层调用） */
export async function runTier({ platform, tier, cmd, cwd, timeoutMs = LIMITS.DEFAULT_TIMEOUT_MS, env, maxBytes = LIMITS.OUT_MAX_BYTES, keepAll = false }) {
  const spec = tierCommand(platform, tier, cmd);
  if (spec.unavailable) throw new LinkError('E_TIER_UNAVAILABLE', spec.unavailable);
  const r = await runProcess(spec.file, spec.args, { cwd, timeoutMs, env, maxBytes, keepAll });
  if (r.spawnError) {
    if (/ENOENT/.test(r.spawnError)) throw new LinkError('E_TIER_UNAVAILABLE', `${spec.file} 不存在`);
    throw new Error(r.spawnError);
  }
  if (r.timedOut) throw new LinkError('E_TIMEOUT', `after ${timeoutMs}ms`);
  return {
    exit: r.exit,
    signal: r.signal,
    stdout: r.stdout,
    stderr: r.stderr,
    truncated: r.truncated,
    durationMs: r.durationMs,
    root_kind: spec.root_kind,
    tier,
    cwd: cwd || null,
    ...(r.fullStdout != null ? { fullStdout: r.fullStdout, fullStderr: r.fullStderr, fullTruncated: r.fullTruncated } : {})
  };
}

/** 诊断：SELinux 拒绝的典型痕迹，供错误映射用 */
export function classifyStderr(stderr) {
  if (/Permission denied|avc:\s*denied/i.test(stderr)) return 'E_SELINUX_DENIED';
  return null;
}
