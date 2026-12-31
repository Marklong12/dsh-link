import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApprovalGate } from '../src/approval.js';
import { SpillStore } from '../src/spill.js';
import { LinkError } from '../src/errors.js';
import { negotiate, LIMITS } from '../src/protocol.js';
import {
  createIdentity, fingerprint, sign, verify, makeEphemeral, deriveSession,
  seal, open, createPairOffer, checkPairCode, TrustStore
} from '../src/identity.js';

test('审批窗口：30 分钟固定窗口，使用不续期', () => {
  let now = 1_000_000;
  const gate = new ApprovalGate({ now: () => now });
  assert.equal(gate.evaluate('phone:root').decision, 'confirm');

  gate.grant('phone:root');
  // 使用数次：每次都在窗口内，但都不延长
  for (let i = 0; i < 5; i++) {
    now += 60_000;
    assert.equal(gate.evaluate('phone:root').decision, 'allow');
  }
  // 再走 26 分钟：累计 31 分钟，窗口应已过期
  now += 26 * 60_000;
  assert.equal(gate.evaluate('phone:root').decision, 'confirm');
});

test('审批窗口：危险命令即使窗口内也要求逐次确认', () => {
  const gate = new ApprovalGate({ now: () => 0 });
  gate.grant('phone:root');
  assert.equal(gate.evaluate('phone:root', { danger: true }).decision, 'confirm');
  assert.equal(gate.evaluate('phone:root', { danger: true }).reason, 'danger_command');
});

test('审批窗口：锁屏与无前台界面都不能批准', () => {
  const gate = new ApprovalGate({ now: () => 0 });
  assert.throws(() => gate.grant('phone:root', { locked: true }), (e) => e instanceof LinkError && e.code === 'E_APPROVAL_DENIED');
  assert.throws(() => gate.grant('phone:root', { front: false }), (e) => e.code === 'E_APPROVAL_DENIED');
  assert.equal(gate.status('phone:root').warm, false);
});

test('审批窗口：没有 self 免确认通道，本机与远程共用同一 scope 判定', () => {
  const gate = new ApprovalGate({ now: () => 0 });
  // 无论调用来自哪里，未批准都是 confirm；接口上也没有 self / source 之类的旁路参数
  assert.equal(gate.evaluate('phone:root').decision, 'confirm');
  assert.equal(gate.evaluate('phone:root', { danger: false }).decision, 'confirm');
  assert.equal(gate.grant.toString().includes('self'), false);
});

test('审批窗口：deny 清掉窗口，需重新批准', () => {
  const gate = new ApprovalGate({ now: () => 0 });
  gate.grant('pc:root');
  gate.deny('pc:root');
  assert.equal(gate.evaluate('pc:root').decision, 'confirm');
});

test('落盘：写入后可读，sha256 与原文一致，过期返回 E_OUTPUT_GONE', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-'));
  let now = 0;
  const store = new SpillStore({ dir, ttl: 1000, quota: 10_000, now: () => now });
  const data = Buffer.from('hello 世界');
  const meta = store.put(data, { cmd: 'echo' });
  assert.equal(meta.bytes, data.length);
  const got = store.get(meta.id);
  assert.deepEqual(got.data, data);
  now = 2000;
  assert.throws(() => store.get(meta.id), (e) => e.code === 'E_OUTPUT_GONE');
});

test('落盘：超配额按 LRU 淘汰，最近访问的留下', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-'));
  let now = 0;
  const store = new SpillStore({ dir, ttl: 1e9, quota: 200, now: () => now });
  const a = store.put(Buffer.alloc(100, 1));
  now = 1;
  const b = store.put(Buffer.alloc(100, 2));
  now = 2;
  store.get(a.id); // a 变成最近访问
  now = 3;
  const c = store.put(Buffer.alloc(100, 3)); // 触发淘汰，应淘汰 b
  assert.ok(store.stat(a.id));
  assert.equal(store.stat(b.id), null);
  assert.ok(store.stat(c.id));
  assert.throws(() => store.get(b.id), (e) => e.code === 'E_OUTPUT_GONE');
});

test('身份：ed25519 签名验签与指纹稳定', () => {
  const id = createIdentity();
  const sig = sign(id.priv, 'dshlink-handshake');
  assert.equal(verify(id.pub, 'dshlink-handshake', sig), true);
  assert.equal(verify(id.pub, 'tampered', sig), false);
  assert.equal(fingerprint(id.pub), id.fp);
  assert.match(id.fp, /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$|^[0-9a-f]{16}$/);
});

test('身份：X25519 ECDH 两端派生出方向一致的会话密钥并可加解密', () => {
  const a = makeEphemeral();
  const b = makeEphemeral();
  const salt = '00ff00ff00ff00ff';
  const ka = deriveSession(a.shared(b.pub), salt, 'client');
  const kb = deriveSession(b.shared(a.pub), salt, 'server');
  const sealed = seal(ka.send, { t: 'req', id: 1, method: 'exec' });
  const opened = open(kb.recv, sealed);
  assert.equal(opened.method, 'exec');
  // 反向
  const back = seal(kb.send, { ok: true });
  assert.deepEqual(open(ka.recv, back), { ok: true });
  // 错的 key 打不开
  assert.throws(() => open(ka.recv, sealed));
});

test('配对：6 位码一次性、5 分钟过期，错码一律 E_PAIR_EXPIRED', () => {
  const id = createIdentity();
  const now = 1_000_000;
  const offer = createPairOffer({ ip: '192.168.1.10', identity: id, now });
  assert.match(offer.code, /^\d{6}$/);
  assert.equal(offer.expiresAt, now + LIMITS.PAIR_TTL_MS);
  assert.match(offer.payload, /^dshlink:\/\/192\.168\.1\.10:47820\?t=[0-9a-f]{32}&fp=/);
  assert.equal(checkPairCode(offer, offer.code, now + 1000), true);
  assert.throws(() => checkPairCode(offer, offer.code, now + LIMITS.PAIR_TTL_MS + 1), (e) => e.code === 'E_PAIR_EXPIRED');
  assert.throws(() => checkPairCode(offer, '000000', now), (e) => e.code === 'E_PAIR_EXPIRED');
});

test('信任库：首次 pin（TOFU），指纹变化拒绝', () => {
  const a = createIdentity();
  const b = createIdentity();
  const ts = new TrustStore();
  ts.pin('phone', a.pub, 'manual');
  assert.equal(ts.verify('phone', a.pub), true);
  assert.equal(ts.verify('phone', b.pub), false);
  assert.throws(() => ts.pin('phone', b.pub), (e) => e.code === 'E_PAIR_EXPIRED');
});

test('协议：版本取交集上界，无交集 E_PROTOCOL_MISMATCH', () => {
  assert.equal(negotiate({ proto: 1, min: 1 }, { proto: 2, min: 1 }), 1);
  assert.equal(negotiate({ proto: 2, min: 2 }, { proto: 2, min: 1 }), 2);
  assert.throws(() => negotiate({ proto: 1, min: 1 }, { proto: 3, min: 2 }), (e) => e.code === 'E_PROTOCOL_MISMATCH');
});
