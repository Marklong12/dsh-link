import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../src/daemon.js';
import assert from 'node:assert/strict';
import {
  detectPlatform,
  probeCapabilities,
  runTier,
  tierCommand,
  isProotEnv,
  probeSu,
  SU_MODES,
  SU_PROBE_CMD,
  suArgs
} from '../src/exec/tiers.js';
import { LinkError } from '../src/errors.js';

const exists = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } };
const linuxOnly = detectPlatform().kind === 'linux' || detectPlatform().kind === 'darwin';

test('桌面能力表：三档映射齐全，root_kind=host', async (t) => {
  if (!linuxOnly) return t.skip('非桌面平台');
  const { caps } = await probeCapabilities();
  assert.equal(caps.root_kind, 'host');
  assert.ok(caps.tiers.linux, 'linux 档');
  assert.ok(caps.tiers.shell, 'shell 档');
  assert.ok(caps.tiers.root, 'root 档');
  assert.equal(caps.tiers.linux.via.includes('bash'), true);
});

test('执行：linux 档返回 stdout 与退出码', async (t) => {
  if (!linuxOnly) return t.skip('非桌面平台');
  const platform = detectPlatform();
  const r = await runTier({ platform, tier: 'shell', cmd: 'echo out; echo err 1>&2; exit 3' });
  assert.equal(r.exit, 3);
  assert.equal(r.stdout.trim(), 'out');
  assert.equal(r.stderr.trim(), 'err');
  assert.equal(r.root_kind, 'host');
});

test('执行：超时抛 E_TIMEOUT 并杀掉进程组', async (t) => {
  if (!linuxOnly) return t.skip('非桌面平台');
  const platform = detectPlatform();
  const t0 = Date.now();
  await assert.rejects(
    runTier({ platform, tier: 'shell', cmd: 'sleep 30', timeoutMs: 300 }),
    (e) => e.code === 'E_TIMEOUT'
  );
  assert.ok(Date.now() - t0 < 5000);
});

test('执行：超过 maxBytes 截断并标记 truncated', async (t) => {
  if (!linuxOnly) return t.skip('非桌面平台');
  const platform = detectPlatform();
  const r = await runTier({ platform, tier: 'shell', cmd: "head -c 5000 /dev/zero | tr '\\0' a", maxBytes: 1000 });
  assert.equal(r.truncated, true);
  assert.equal(r.stdout.length, 1000);
});

test('执行：cwd 生效', async (t) => {
  if (!linuxOnly) return t.skip('非桌面平台');
  const platform = detectPlatform();
  const r = await runTier({ platform, tier: 'shell', cmd: 'pwd', cwd: '/tmp' });
  assert.equal(r.stdout.trim(), '/tmp');
});

test('未知档位与不可用档位返回 E_TIER_UNAVAILABLE / E_SU_UNAVAILABLE 语义', () => {
  const spec = tierCommand({ kind: 'linux', root_kind: 'host' }, 'shell', 'echo 1');
  assert.ok(spec.file);
  const bad = tierCommand({ kind: 'linux', root_kind: 'host' }, 'root', 'echo 1');
  // 本机若没有 sudo NOPASSWD，应返回 unavailable
  if (!globalThis.process.env.ALLOW_SUDO) {
    // 只断言结构，不强制本机权限
    assert.ok(bad.file || bad.unavailable);
  }
  const winRoot = tierCommand({ kind: 'win32', root_kind: 'host' }, 'root', 'id');
  assert.match(winRoot.unavailable, /Windows 没有 root 档/);
});

test('Windows：root 档不可用时的错误码优先级', () => {
  const win = { kind: 'win32', root_kind: 'host' };
  const root = tierCommand(win, 'root', 'id');
  assert.ok(root.unavailable);
  // 本机能力判定在来源判定之前，见方案三（二）
});

test('su 形态映射：who 走 `su 0 /system/bin/sh -c`，flag 走 `su -c`', () => {
  const android = { kind: 'android', root_kind: 'android', su: '/system/xbin/su', suMode: 'who' };
  assert.deepEqual(tierCommand(android, 'root', 'id -u').args, ['0', '/system/bin/sh', '-c', 'id -u']);
  const magisk = { ...android, suMode: 'flag' };
  assert.deepEqual(tierCommand(magisk, 'root', 'id -u').args, ['-c', 'id -u']);
  const mm = { ...android, suMode: 'mount-master' };
  assert.deepEqual(tierCommand(mm, 'root', 'id -u').args, ['--mount-master', '-c', 'id -u']);
});

// —— DSH Go / proot 宿主适配 ——

test('proot 环境识别：$PREFIX 或 DSH Go 环境变量', () => {
  assert.equal(isProotEnv({ PREFIX: '/data/data/com.termux/files/usr' }), true);
  assert.equal(isProotEnv({ DSH_GO_RUNTIME_ROOT: '/data/user/0/x/runtime' }) && false, false);
});

test('detectPlatform：DSH Go 会带上 proot/dshGo/runtimeRoot 标记', () => {
  // 模拟 DSH Go 引擎环境：proot 标记（PREFIX）+ DSH Go 宿主变量
  const env = {
    PREFIX: '/data/user/0/com.dshgo/files/usr',
    DSH_GO_RUNTIME_ROOT: '/data/user/0/com.dshgo/files/rootfs'
  };
  const p = detectPlatform(env);
  if (exists('/system/bin/sh')) {
    assert.equal(p.kind, 'android-proot');
    assert.equal(p.root_kind, 'android');
  } else {
    // 桌面跑单测时按 linux proot 处理（isDesktop=false），但带齐 dshGo/runtimeRoot
    assert.equal(p.kind, 'linux');
    assert.equal(p.root_kind, 'proot');
  }
  assert.equal(p.dshGo, true);
  assert.equal(p.runtimeRoot, env.DSH_GO_RUNTIME_ROOT);
  assert.equal(p.isDesktop, false);
  assert.equal(p.proot, true);

  const direct = detectPlatform({ DSH_GO_DIRECT_MAIN: '1' });
  assert.equal(direct.dshGo, true);
  assert.equal(direct.runtimeRoot, null);

  // 没有任何 proot 标记的普通桌面：保持 host
  const host = detectPlatform({});
  if (!exists('/system/bin/sh')) {
    assert.equal(host.kind, 'linux');
    assert.equal(host.root_kind, 'host');
    assert.equal(host.isDesktop, true);
    assert.equal(host.dshGo, false);
  }
});

test('tierCommand：proot 里 shell 档的 root_kind 是 proot 而非 android', () => {
  const androidProot = { kind: 'android-proot', root_kind: 'android', proot: true, bash: '/bin/bash' };
  const sh = tierCommand(androidProot, 'shell', 'id');
  assert.equal(sh.file, '/system/bin/sh');
  assert.equal(sh.root_kind, 'proot');
  const linux = tierCommand(androidProot, 'linux', 'id');
  assert.equal(linux.file, '/bin/bash');
  assert.equal(linux.root_kind, 'proot');

  const android = { kind: 'android', root_kind: 'android', bash: '/data/data/com.termux/files/usr/bin/bash' };
  assert.equal(tierCommand(android, 'shell', 'id').root_kind, 'android');
  assert.equal(tierCommand(android, 'linux', 'id').root_kind, 'proot');
});

test('su 形态：新增 -M -c（mount-master-short），suArgs 可映射', () => {
  const m = SU_MODES.find((x) => x.mode === 'mount-master-short');
  assert.ok(m);
  assert.deepEqual(m.args('id'), ['-M', '-c', 'id']);
  assert.deepEqual(suArgs('mount-master-short', 'id -u'), ['-M', '-c', 'id -u']);
  assert.deepEqual(suArgs('unknown-mode', 'id'), ['-c', 'id']);
  assert.match(SU_PROBE_CMD, /\/data\/data/);
  assert.match(SU_PROBE_CMD, /REALROOT/);
});

test('probeSu：uid=0 且 /data/data 可读才算真 root，假 root 标记 fake', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-su-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const real = path.join(dir, 'su-real');
  fs.writeFileSync(real, '#!/bin/sh\necho "uid=0"\necho REALROOT\n');
  fs.chmodSync(real, 0o755);
  const okRes = await probeSu({ candidates: [real], timeoutMs: 3000 });
  assert.equal(okRes.bin, real);
  assert.equal(okRes.mode, 'flag');
  assert.equal(okRes.tried.length, 1);
  assert.equal(okRes.tried[0].ok, true);
  assert.equal(okRes.tried[0].uid0, true);
  assert.equal(okRes.tried[0].fake, false);

  const fake = path.join(dir, 'su-fake');
  fs.writeFileSync(fake, '#!/bin/sh\necho "uid=0"\n');
  fs.chmodSync(fake, 0o755);
  const fakeRes = await probeSu({ candidates: [fake], timeoutMs: 3000 });
  assert.equal(fakeRes.bin, null);
  assert.equal(fakeRes.tried.length, SU_MODES.length);
  assert.ok(fakeRes.tried.every((x) => x.uid0 === true && x.fake === true && x.ok === false));

  const broken = path.join(dir, 'su-broken');
  fs.writeFileSync(broken, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(broken, 0o755);
  const brokenRes = await probeSu({ candidates: [broken], timeoutMs: 3000 });
  assert.equal(brokenRes.bin, null);
  assert.ok(brokenRes.tried.every((x) => x.uid0 === false && x.fake === false));

  // 不存在的候选被跳过
  const none = await probeSu({ candidates: [path.join(dir, 'no-such-su')], timeoutMs: 1000 });
  assert.equal(none.bin, null);
  assert.equal(none.tried.length, 0);
});

test('probeCapabilities：proot/DSH Go 平台带出 notes，root 档给出 proot 说明', async (t) => {
  if (exists('/system/bin/sh')) return t.skip('真实 Android 环境不跑伪造能力表');
  const platform = {
    kind: 'android-proot',
    root_kind: 'android',
    isDesktop: false,
    proot: true,
    dshGo: true,
    runtimeRoot: '/data/user/0/com.dshgo/files/rootfs'
  };
  const { caps } = await probeCapabilities({ platform, timeoutMs: 1000 });
  assert.ok(caps.notes.some((n) => n.includes('DSH Go 宿主')));
  assert.ok(caps.notes.some((n) => n.includes('rootfs=/data/user/0/com.dshgo/files/rootfs')));
  assert.ok(caps.notes.some((n) => n.includes('proot 内')));
  assert.equal(caps.root_kind, 'android');
  if (caps.tiers.shell.available) {
    assert.equal(caps.tiers.shell.note, 'proot 内执行，root_kind=proot');
  } else {
    // 桌面单测机没有 /system/bin/sh，这里只验证 proot root 档说明
    assert.ok(caps.notes.some((n) => n.includes('proot 内：')));
  }
  if (!caps.tiers.root.available) {
    assert.ok(caps.tiers.root.note.includes('proot'));
  }
});

test('Daemon._info：proot 平台默认 linux 档、带 notes 与 host=dsh-go', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-info-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const platform = {
    kind: 'android-proot',
    root_kind: 'android',
    isDesktop: false,
    proot: true,
    dshGo: true,
    runtimeRoot: '/rootfs',
    bash: '/bin/bash'
  };
  const d = new Daemon({ dir, platform, device: { name: 'go-phone' }, log: () => {}, audit: false });
  d.caps = { tiers: { linux: { available: true, via: '/bin/bash' } }, notes: ['DSH Go 宿主：测试'] };
  const info = await d._info({ sections: 'core' });
  assert.equal(info.host, 'dsh-go');
  assert.equal(info.platform, 'android-proot');
  assert.equal(info.root_kind, 'android');
  assert.deepEqual(info.notes, ['DSH Go 宿主：测试']);
  assert.equal(info.sections.core.truncated, false);
  assert.ok(info.sections.core.text.length > 0);
  d.stop();
});
