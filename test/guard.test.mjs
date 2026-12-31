import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDanger } from '../src/guard.js';

test('普通命令不拦截', () => {
  for (const c of [
    'ls -la /sdcard',
    'pm list packages',
    'cat /data/data/com.example/shared_prefs/a.xml',
    'rm -rf /data/data/com.example/cache',
    'rm -rf /sdcard/Download/tmp',
    'logcat -d | grep foo',
    'getprop ro.build.version.release'
  ]) {
    assert.equal(checkDanger(c).danger, false, c);
  }
});

test('顶层递归删除命中', () => {
  for (const c of [
    'rm -rf /',
    'rm -rf /*',
    'rm -rf /data',
    'rm -rf /data/',
    'rm -rf /data/*',
    'rm -rf /data/data',
    'rm -rf /data/data/*',
    'rm -rf /data/adb',
    'rm -rf /data/adb/*',
    'rm -rf /sdcard',
    'rm -r -f /system',
    'rm --recursive /vendor'
  ]) {
    assert.equal(checkDanger(c).danger, true, c);
  }
});

test('包级与子目录删除放行', () => {
  for (const c of ['rm -rf /data/data/com.foo', 'rm -rf /data/adb/modules/x', 'rm -rf /system/app/x']) {
    assert.equal(checkDanger(c).danger, false, c);
  }
});

test('破坏性命令命中', () => {
  for (const c of [
    'dd if=/dev/zero of=/dev/block/bootdevice/by-name/boot',
    'mkfs.ext4 /dev/block/sda1',
    'fastboot flash boot boot.img',
    'mount -o remount,rw /system',
    'mount -o remount /',
    'pm uninstall com.foo',
    'settings put secure lockscreen.disabled 1',
    'echo x > /system/build.prop',
    'cp foo /vendor/etc/x',
    'sed -i s/a/b/ /system/build.prop'
  ]) {
    assert.equal(checkDanger(c).danger, true, c);
  }
});

test('复合命令与嵌套命令能拆开匹配', () => {
  for (const c of [
    'ls && rm -rf /',
    'true; rm -rf /data',
    'echo hi | rm -rf /',
    'sh -c "rm -rf /"',
    "/bin/bash -c 'rm -rf /data/adb'",
    'su -c "rm -rf /system"',
    'sudo rm -rf /',
    'echo $(rm -rf /)',
    'echo `rm -rf /`'
  ]) {
    assert.equal(checkDanger(c).danger, true, c);
  }
});

test('相似但不命中的写法不被误杀', () => {
  for (const c of [
    'echo "rm -rf /"',
    "echo 'rm -rf /'",
    'grep "rm -rf /" log.txt',
    'rm -f /data/anr/traces.txt',
    'mount | grep remount'
  ]) {
    assert.equal(checkDanger(c).danger, false, c);
  }
});

test('命中项带规则名与原文，供确认弹窗展示', () => {
  const r = checkDanger('ls && rm -rf /data/adb');
  assert.equal(r.danger, true);
  assert.ok(r.hits.some((h) => h.rule === 'rm_recursive_top' && h.command.includes('rm -rf /data/adb')));
});
