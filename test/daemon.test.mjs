import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../src/daemon.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

async function pairPair() {
  const a = new Daemon({ dir: tmp('dsh-a-'), device: { name: 'pc' }, askApproval: async () => true, log: () => {} });
  const b = new Daemon({ dir: tmp('dsh-b-'), device: { name: 'phone' }, askApproval: async () => true, log: () => {} });
  await a.start({ host: '127.0.0.1', port: 0 });
  const offer = await a.createOffer({ ip: '127.0.0.1' });
  const joined = await b.connectTo({ host: '127.0.0.1', port: a.port, code: offer.code });
  return { a, b, offer, joined };
}

test('daemon：配对后双向 exec，self 走本地不经网络', async (t) => {
  const { a, b, joined } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  assert.equal(joined.fp, a.identity.fp);

  // B → A
  const r1 = await b.invoke('exec', { peer: a.identity.fp, shell: 'shell', cmd: 'echo from-a; exit 0' });
  assert.equal(r1.exit, 0);
  assert.equal(r1.stdout.trim(), 'from-a');
  assert.equal(r1.root_kind, 'host');

  // A → B（同一条连接的反向请求）
  const r2 = await a.invoke('exec', { peer: b.identity.fp, shell: 'shell', cmd: 'echo from-b' });
  assert.equal(r2.stdout.trim(), 'from-b');

  // self：不经网络
  const r3 = await b.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo local' });
  assert.equal(r3.stdout.trim(), 'local');
});

test('daemon：桌面 root 拒绝远程、允许本机（需窗口批准）', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });

  const capsA = await a.capabilities();
  // 判定顺序：先平台能力，后请求来源
  const expected = capsA.tiers.root.available ? 'E_REMOTE_ROOT_DENIED' : 'E_TIER_UNAVAILABLE';
  await assert.rejects(
    b.invoke('exec', { peer: a.identity.fp, shell: 'root', cmd: 'id' }),
    (e) => e.code === expected
  );

  if (capsA.tiers.root.available) {
    const r = await a.invoke('exec', { peer: 'self', shell: 'root', cmd: 'id' });
    assert.match(r.stdout, /uid=0/);
  } else {
    await assert.rejects(a.invoke('exec', { peer: 'self', shell: 'root', cmd: 'id' }), (e) => e.code === 'E_TIER_UNAVAILABLE');
  }
});

test('daemon：拒绝确认时不执行，返回 E_APPROVAL_DENIED', async (t) => {
  const dir = tmp('dsh-c-');
  const a = new Daemon({ dir, device: { name: 'pc-deny' }, askApproval: async () => false });
  await a.start({ host: '127.0.0.1', port: 0 });
  t.after(() => a.stop());
  // 灾难命令无论哪档都要确认，这里直接拒绝
  await assert.rejects(
    a.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'rm -rf /' }),
    (e) => e.code === 'E_APPROVAL_DENIED'
  );
  // 普通命令不需要确认，直接放行
  const r = await a.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo ok' });
  assert.equal(r.stdout.trim(), 'ok');
});

test('daemon：窗口内普通 root 命令不再询问，灾难命令仍逐次询问', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  const capsA = await a.capabilities();
  if (!capsA.tiers.root.available) return t.skip('本机没有可用 root 档');

  let asks = 0;
  a.askApproval = async () => { asks++; return true; };
  await a.invoke('exec', { peer: 'self', shell: 'root', cmd: 'id' });
  assert.equal(asks, 1);
  await a.invoke('exec', { peer: 'self', shell: 'root', cmd: 'id' });
  assert.equal(asks, 1, '窗口内不重复询问');
  await a.invoke('exec', { peer: 'self', shell: 'root', cmd: 'rm -rf /data/adb' });
  assert.equal(asks, 2, '灾难命令逐次确认');
});

test('daemon：peer.list 列出 self 与对端', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  const list = a.listPeers();
  assert.equal(list.self.name, 'pc');
  assert.equal(list.peers.length, 1);
  assert.equal(list.peers[0].online, true);
  assert.ok(list.peers[0].name === 'phone');
  assert.equal((await b.listPeers()).peers[0].online, true);
});

test('daemon：info 按节返回，默认 core', async (t) => {
  const { a } = await pairPair();
  t.after(() => { a.stop(); });
  const r = await a.invoke('info', { peer: 'self' });
  assert.ok(Object.keys(r.sections).includes('core'));
  assert.ok(r.sections.core.text.length > 0);
  const r2 = await a.invoke('info', { peer: 'self', sections: 'core,storage' });
  assert.ok(r2.sections.storage.text.includes('/'));
});

test('daemon：unpair 后对端被移除', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  const before = a.listPeers().peers.length;
  assert.equal(before, 1);
  await a._unpair({ peer: b.identity.fp });
  assert.equal(a.listPeers().peers.length, 0);
  assert.equal(Object.keys(a.trust.entries).filter((k) => !k.startsWith('cert:')).length, 0);
});

test('daemon：解绑会通知对端一起撤销，之后无法免码重连', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  const fpA = a.identity.fp;
  const fpB = b.identity.fp;
  const r = await a._unpair({ peer: fpB });
  assert.equal(r.peer_revoked, true);
  assert.equal(Object.keys(a.trust.entries).filter((k) => !k.startsWith('cert:')).length, 0);
  // 对端也删掉了信任
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(Object.keys(b.trust.entries).filter((k) => !k.startsWith('cert:')).length, 0);
  // 再连必须重新配对
  await assert.rejects(
    b._open({ host: '127.0.0.1', port: a.port, expectedFp: fpA }),
    (e) => e.code === 'E_APPROVAL_DENIED' || e.code === 'E_PAIR_EXPIRED'
  );
});
