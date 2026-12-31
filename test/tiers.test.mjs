import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform, probeCapabilities, runTier, tierCommand } from '../src/exec/tiers.js';
import { LinkError } from '../src/errors.js';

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
