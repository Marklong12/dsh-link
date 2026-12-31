import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon, hostCwdFor } from '../src/daemon.js';
import { RequestJournal } from '../src/journal.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pairPair(opts = {}) {
  const a = new Daemon({ dir: tmp('dsh-a-'), device: { name: 'pc' }, askApproval: async () => true, log: () => {}, ...opts });
  const b = new Daemon({ dir: tmp('dsh-b-'), device: { name: 'phone' }, askApproval: async () => true, log: () => {}, ...opts });
  await a.start({ host: '127.0.0.1', port: 0 });
  const offer = await a.createOffer({ ip: '127.0.0.1' });
  await b.connectTo({ host: '127.0.0.1', port: a.port, code: offer.code });
  return { a, b };
}

test('传输（self）：pull / push 校验 sha256，缺失文件返回 E_OUTPUT_GONE', async (t) => {
  const dir = tmp('dsh-self-');
  const d = new Daemon({ dir, device: { name: 'pc' }, log: () => {} });
  const src = path.join(tmp('src-'), 'a.txt');
  fs.writeFileSync(src, 'hello 传输');
  const pulled = await d.invoke('transfer', { peer: 'self', direction: 'pull', path: src, dest: path.join(dir, 'got.txt') });
  assert.equal(pulled.verified, true);
  assert.equal(fs.readFileSync(path.join(dir, 'got.txt'), 'utf8'), 'hello 传输');

  const pushed = await d.invoke('transfer', { peer: 'self', direction: 'push', path: src, dest: path.join(dir, 'pushed.txt') });
  assert.equal(pushed.verified, true);
  assert.equal(fs.readFileSync(path.join(dir, 'pushed.txt'), 'utf8'), 'hello 传输');

  await assert.rejects(
    d.invoke('transfer', { peer: 'self', direction: 'pull', path: path.join(dir, 'nope.bin') }),
    (e) => e.code === 'E_OUTPUT_GONE'
  );
  d.stop();
});

test('传输（远程）：pull 分块与断点续传、push 落对端并校验 sha256', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  const srcDir = tmp('src-');
  const src = path.join(srcDir, 'big.bin');
  const data = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7) % 251));
  fs.writeFileSync(src, data);

  // a → b pull（b 拉 a 上的文件）
  const dest = path.join(tmp('dest-'), 'big.bin');
  const r = await b.invoke('transfer', { peer: a.identity.fp, direction: 'pull', path: src, dest });
  assert.equal(r.verified, true);
  assert.equal(r.bytes, data.length);
  assert.equal(r.resumed_from, 0);
  assert.deepEqual(fs.readFileSync(dest), data);

  // 断点续传：dest 预置前半段，应识别 offset 并只补后半段
  const dest2 = path.join(tmp('dest2-'), 'big.bin');
  fs.mkdirSync(path.dirname(dest2), { recursive: true });
  fs.writeFileSync(dest2, data.subarray(0, 100_000));
  const r2 = await b.invoke('transfer', { peer: a.identity.fp, direction: 'pull', path: src, dest: dest2 });
  assert.equal(r2.resumed_from, 100_000);
  assert.deepEqual(fs.readFileSync(dest2), data);

  // b → a push：把本地文件推到 a
  const remoteDest = path.join(tmp('remote-'), 'pushed.bin');
  const p = await b.invoke('transfer', { peer: a.identity.fp, direction: 'push', path: src, dest: remoteDest });
  assert.equal(p.verified, true);
  assert.deepEqual(fs.readFileSync(remoteDest), data);
  assert.equal(fs.existsSync(`${remoteDest}.dshlink-part`), false);

  // 对端不存在的文件
  await assert.rejects(
    b.invoke('transfer', { peer: a.identity.fp, direction: 'pull', path: path.join(srcDir, 'missing.bin') }),
    (e) => e.code === 'E_OUTPUT_GONE'
  );
});

test('传输（远程）：push 断点续传复用 .dshlink-part', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  const src = path.join(tmp('src-'), 'resume.bin');
  const data = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 200));
  fs.writeFileSync(src, data);
  const remoteDest = path.join(tmp('remote-'), 'resume.bin');
  fs.mkdirSync(path.dirname(remoteDest), { recursive: true });
  // 模拟上一次中断留下了前半段
  fs.writeFileSync(`${remoteDest}.dshlink-part`, data.subarray(0, 80_000));
  const p = await b.invoke('transfer', { peer: a.identity.fp, direction: 'push', path: src, dest: remoteDest });
  assert.equal(p.resumed_from, 80_000);
  assert.deepEqual(fs.readFileSync(remoteDest), data);
});

test('后台任务（远程）：bg 启动、轮询状态与输出、kill', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  const j = await a.invoke('exec', { peer: b.identity.fp, shell: 'shell', cmd: 'sleep 0.4; echo bg-done', bg: true });
  assert.match(j.job_id, /^job_/);
  assert.equal(j.state, 'running');

  let st;
  for (let i = 0; i < 60; i++) {
    st = await a.invoke('job', { peer: b.identity.fp, job_id: j.job_id, action: 'status' });
    if (st.state !== 'running') break;
    await sleep(50);
  }
  assert.equal(st.state, 'done');
  assert.equal(st.exit, 0);
  const out = await a.invoke('job', { peer: b.identity.fp, job_id: j.job_id, action: 'output' });
  assert.match(out.stdout, /bg-done/);

  const long = await b.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'sleep 30', bg: true });
  const killed = await b.invoke('job', { peer: 'self', job_id: long.job_id, action: 'kill' });
  assert.equal(killed.state, 'killed');
});

test('后台任务：幂等键去重（同键同 job_id，不同键不同）', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  const j1 = await b.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo one', bg: true, idempotent: true, idempotency_key: 'k1' });
  const j2 = await b.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo two', bg: true, idempotent: true, idempotency_key: 'k1' });
  assert.equal(j1.job_id, j2.job_id);
  const j3 = await b.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo three', bg: true, idempotent: true, idempotency_key: 'k2' });
  assert.notEqual(j1.job_id, j3.job_id);
});

test('请求日志与幂等：重启后命中缓存；非幂等 unknown 拒绝；幂等可重投；过期返回 E_RESULT_EXPIRED', async (t) => {
  const dir = tmp('dsh-journal-');
  const d1 = new Daemon({ dir, device: { name: 'pc' }, log: () => {} });
  const r1 = await d1.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo first-result', rid: 'rid-cache' });
  assert.equal(r1.stdout.trim(), 'first-result');
  // 同进程同 rid 再调用（不同命令）也应命中缓存
  const r1b = await d1.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo second-result', rid: 'rid-cache' });
  assert.equal(r1b.stdout.trim(), 'first-result');

  // 模拟崩溃：派发后没有结果
  d1.journal.begin('rid-lost', { method: 'exec' });
  d1.stop();

  const d2 = new Daemon({ dir, device: { name: 'pc' }, log: () => {} });
  t.after(() => d2.stop());
  const cached = await d2.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo different', rid: 'rid-cache' });
  assert.equal(cached.stdout.trim(), 'first-result');

  await assert.rejects(
    d2.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo retry', rid: 'rid-lost' }),
    (e) => e.code === 'E_UNKNOWN_STATE'
  );
  // 幂等请求可用同一 rid 重投
  const retry = await d2.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo retry-ok', rid: 'rid-lost', idempotent: true });
  assert.equal(retry.stdout.trim(), 'retry-ok');

  // 缓存过期
  const d3 = new Daemon({
    dir,
    device: { name: 'pc' },
    log: () => {},
    journal: new RequestJournal({ dir: path.join(dir, 'journal'), ttlMs: -1 })
  });
  t.after(() => d3.stop());
  await assert.rejects(
    d3.invoke('exec', { peer: 'self', shell: 'shell', cmd: 'echo x', rid: 'rid-cache' }),
    (e) => e.code === 'E_RESULT_EXPIRED'
  );
});

test('自动重连：对端断开后按退避重连并恢复双向调用', async (t) => {
  const a = new Daemon({ dir: tmp('dsh-a-'), device: { name: 'pc' }, log: () => {} });
  const b = new Daemon({
    dir: tmp('dsh-b-'), device: { name: 'phone' }, log: () => {},
    reconnect: { baseMs: 30, maxMs: 80, maxAttempts: 100 }
  });
  await a.start({ host: '127.0.0.1', port: 0 });
  const offer = await a.createOffer({ ip: '127.0.0.1' });
  await b.connectTo({ host: '127.0.0.1', port: a.port, code: offer.code });
  t.after(() => { a.stop(); b.stop(); });

  // 模拟网络中断：服务端主动断开连接
  [...a.server.sessions][0].close('network-drop');

  // 等待 b 自动重连
  let online = false;
  for (let i = 0; i < 80; i++) {
    await sleep(30);
    const p = b.listPeers().peers.find((x) => x.fp === a.identity.fp);
    const q = a.listPeers().peers.find((x) => x.fp === b.identity.fp);
    if (p?.online && q?.online) { online = true; break; }
  }
  assert.equal(online, true, '应在退避窗口内重连成功');

  // 重连后双向调用仍正常，且不需要重新配对
  const r = await b.invoke('exec', { peer: a.identity.fp, shell: 'shell', cmd: 'echo reconnected' });
  assert.equal(r.stdout.trim(), 'reconnected');
  const back = await a.invoke('exec', { peer: b.identity.fp, shell: 'shell', cmd: 'echo reverse' });
  assert.equal(back.stdout.trim(), 'reverse');
});

test('解绑后不再重连，地址记录一并清除', async (t) => {
  const a = new Daemon({ dir: tmp('dsh-a-'), device: { name: 'pc' }, log: () => {} });
  const b = new Daemon({
    dir: tmp('dsh-b-'), device: { name: 'phone' }, log: () => {},
    reconnect: { baseMs: 20, maxMs: 40, maxAttempts: 100 }
  });
  await a.start({ host: '127.0.0.1', port: 0 });
  const offer = await a.createOffer({ ip: '127.0.0.1' });
  await b.connectTo({ host: '127.0.0.1', port: a.port, code: offer.code });
  t.after(() => { a.stop(); b.stop(); });
  assert.ok(b.addresses[a.identity.fp]);

  await b._unpair({ peer: a.identity.fp });
  assert.equal(b.addresses[a.identity.fp], undefined);
  assert.equal(b.listPeers().peers.length, 0);
  await sleep(200);
  assert.equal(b.listPeers().peers.length, 0, '解绑后不应自动重连');
  assert.equal(b.trust.entries[a.identity.fp], undefined);
});

test('并发与路由：远程并发 8 条正常、第 9 条 E_BUSY；串设备不串结果', async (t) => {
  const { a, b } = await pairPair();
  t.after(() => { a.stop(); b.stop(); });
  const tasks = Array.from({ length: 8 }, (_, i) =>
    a.invoke('exec', { peer: b.identity.fp, shell: 'shell', cmd: `sleep 0.15; echo job-${i}` })
  );
  const results = await Promise.all(tasks);
  results.forEach((r, i) => assert.equal(r.stdout.trim(), `job-${i}`));

  // 第 9 条在 8 条占满期间应 E_BUSY
  const burst = Array.from({ length: 8 }, () =>
    a.invoke('exec', { peer: b.identity.fp, shell: 'shell', cmd: 'sleep 0.3; echo x' }).catch((e) => e)
  );
  await sleep(30);
  await assert.rejects(
    a.invoke('exec', { peer: b.identity.fp, shell: 'shell', cmd: 'echo 9th' }),
    (e) => e.code === 'E_BUSY'
  );
  await Promise.all(burst);
});

test('host_cwd：WSL 的 /mnt/c 映射为 C:\\，非 Windows 原样返回', () => {
  assert.equal(hostCwdFor({ kind: 'win32' }, 'linux', '/mnt/c/Users/me'), 'C:\\Users\\me');
  assert.equal(hostCwdFor({ kind: 'win32' }, 'linux', '/mnt/d'), 'D:\\');
  assert.equal(hostCwdFor({ kind: 'linux' }, 'shell', '/tmp'), '/tmp');
  assert.equal(hostCwdFor({ kind: 'win32' }, 'shell', '/tmp'), '/tmp');
  assert.equal(hostCwdFor({ kind: 'linux' }, 'shell', null), null);
});
