import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConcurrencyGate } from '../src/concurrency.js';
import { RequestJournal } from '../src/journal.js';
import { JobManager } from '../src/jobs.js';
import { sha256File, sha256Buf, writeAt, resumeOffset, streamFile, resolveRemotePath } from '../src/transfer.js';
import { encodeQuery, encodeAnswer, parsePacket } from '../src/discovery.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('并发闸门：超过 8 条立即 E_BUSY，释放后可再用', async () => {
  const gate = new ConcurrencyGate({ maxStreams: 2 });
  const r1 = await gate.acquire('normal');
  const r2 = await gate.acquire('normal');
  await assert.rejects(gate.acquire('normal'), (e) => e.code === 'E_BUSY');
  r1();
  r1(); // 幂等
  assert.equal(gate.snapshot().active, 1);
  const r3 = await gate.acquire('normal');
  r2();
  r3();
  assert.equal(gate.snapshot().active, 0);
});

test('并发闸门：root 档串行排队，等待超时返回 E_BUSY', async () => {
  const gate = new ConcurrencyGate({ maxStreams: 8, rootConcurrency: 1, rootWaitMs: 80 });
  const first = await gate.acquire('root');
  assert.equal(gate.snapshot().activeRoot, 1);
  // 第二个 root 排队，稍后释放第一个，它应被唤醒
  const p2 = gate.acquire('root');
  assert.equal(gate.snapshot().queued, 1);
  const normal = await gate.acquire('normal'); // 普通档不受 root 串行影响
  setTimeout(() => first(), 20);
  const second = await p2;
  assert.equal(gate.snapshot().activeRoot, 1);
  second();
  normal();
  // 再占用并让排队超时
  const hold = await gate.acquire('root');
  await assert.rejects(gate.acquire('root'), (e) => e.code === 'E_BUSY');
  hold();
});

test('请求日志：派发前落盘、完成缓存、重启后可恢复', () => {
  const dir = tmp('journal-');
  const j = new RequestJournal({ dir, now: () => 1000 });
  j.begin('rid-1', { method: 'exec' });
  j.complete('rid-1', { ok: true, result: { exit: 0, stdout: 'ok' } });
  assert.deepEqual(j.lookup('rid-1'), {
    state: 'done',
    entry: { rid: 'rid-1', method: 'exec', state: 'done', ok: true, result: { exit: 0, stdout: 'ok' }, ts: 1000, doneAt: 1000 }
  });

  // 失败结果同样缓存
  j.begin('rid-2', { method: 'exec' });
  j.complete('rid-2', { ok: false, error: { code: 'E_APPROVAL_DENIED' } });
  assert.equal(j.lookup('rid-2').entry.ok, false);

  // 模拟重启：同一个目录新建实例
  const j2 = new RequestJournal({ dir, now: () => 1000 });
  assert.equal(j2.lookup('rid-1').state, 'done');
  assert.equal(j2.lookup('rid-1').entry.result.stdout, 'ok');
  assert.equal(j2.lookup('rid-2').entry.error.code, 'E_APPROVAL_DENIED');
  // 过期后返回 expired
  const j3 = new RequestJournal({ dir, now: () => 1000 + 10 * 60 * 1000 + 1 });
  assert.equal(j3.lookup('rid-1').state, 'expired');
  // 从未见过的 rid 为 null
  assert.equal(j2.lookup('rid-unknown'), null);
});

test('请求日志：派发后没有结果（崩溃）→ unknown；重新派发成功覆盖 unknown', () => {
  const dir = tmp('journal-');
  const j = new RequestJournal({ dir });
  j.begin('rid-crash', { method: 'exec' });
  const j2 = new RequestJournal({ dir });
  assert.equal(j2.lookup('rid-crash').state, 'unknown');
  // 幂等重投：重新 begin + complete 覆盖掉 unknown
  j2.begin('rid-crash', { method: 'exec' });
  j2.complete('rid-crash', { ok: true, result: { exit: 0 } });
  const j3 = new RequestJournal({ dir });
  assert.equal(j3.lookup('rid-crash').state, 'done');
});

test('请求日志：超大结果不落正文，重启后按过期处理', () => {
  const dir = tmp('journal-');
  const j = new RequestJournal({ dir, maxResultBytes: 32 });
  j.begin('rid-big', { method: 'exec' });
  j.complete('rid-big', { ok: true, result: { stdout: 'x'.repeat(1000) } });
  const j2 = new RequestJournal({ dir });
  assert.equal(j2.lookup('rid-big').state, 'expired');
});

test('后台任务：启动、查询输出与退出码', async (t) => {
  const mgr = new JobManager({ dir: tmp('jobs-'), pollMs: 200 });
  t.after(() => mgr.stop());
  const j = mgr.start({ cmd: 'echo job-out; echo job-err 1>&2; exit 4', tier: 'shell' });
  assert.match(j.job_id, /^job_[0-9a-f]+$/);
  for (let i = 0; i < 50; i++) {
    const st = mgr.view(j.job_id);
    if (st.state !== 'running') break;
    await sleep(30);
  }
  const st = mgr.view(j.job_id);
  assert.equal(st.state, 'done');
  assert.equal(st.exit, 4);
  const out = mgr.output(j.job_id);
  assert.match(out.stdout, /job-out/);
  assert.match(out.stderr, /job-err/);
  assert.equal(out.truncated, false);
});

test('后台任务：kill 终止长任务；幂等键去重', async (t) => {
  const mgr = new JobManager({ dir: tmp('jobs-'), pollMs: 200 });
  t.after(() => mgr.stop());
  const j = mgr.start({ cmd: 'sleep 30', tier: 'shell' });
  await sleep(80);
  const k = mgr.kill(j.job_id);
  assert.equal(k.state, 'killed');
  assert.equal(mgr.view(j.job_id).state, 'killed');

  const a = mgr.start({ cmd: 'echo once', tier: 'shell', idempotent: true, key: 'build-1' });
  const b = mgr.start({ cmd: 'echo once-again', tier: 'shell', idempotent: true, key: 'build-1' });
  assert.equal(a.job_id, b.job_id);
  const c = mgr.start({ cmd: 'echo again', tier: 'shell', idempotent: true, key: 'build-2' });
  assert.notEqual(a.job_id, c.job_id);
});

test('后台任务：重启后仍存活的任务继续跟踪，pid 已死且无退出记录为 unknown', async (t) => {
  const dir = tmp('jobs-');
  const mgr = new JobManager({ dir, pollMs: 200 });
  const alive = mgr.start({ cmd: 'sleep 2', tier: 'shell' });
  const deadDir = tmp('jobs-dead-');
  fs.writeFileSync(
    path.join(deadDir, 'jobs.json'),
    JSON.stringify({
      jobs: {
        job_dead000001: {
          job_id: 'job_dead000001', cmd: 'echo x', tier: 'shell', pid: 999999, startedAt: 1,
          state: 'running', exit: null, signal: null, endedAt: null, root_kind: 'host', idempotent: false, key: null
        }
      }
    })
  );
  // 重新构造管理器，模拟 daemon 重启
  mgr.stop();
  const mgr2 = new JobManager({ dir, pollMs: 200 });
  t.after(() => mgr2.stop());
  assert.equal(mgr2.view(alive.job_id).state, 'running');
  mgr2.job = null;
  const mgr3 = new JobManager({ dir: deadDir, pollMs: 200 });
  t.after(() => mgr3.stop());
  assert.equal(mgr3.view('job_dead000001').state, 'unknown');
  // 清理睡眠进程
  try { process.kill(-mgr2.view(alive.job_id).pid, 'SIGKILL'); } catch {}
  await sleep(50);
});

test('传输辅助：sha256、分块发送、断点偏移与写偏移', async () => {
  const dir = tmp('transfer-');
  const src = path.join(dir, 'a.bin');
  const data = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));
  fs.writeFileSync(src, data);
  const { sha256, size } = await sha256File(src);
  assert.equal(size, data.length);
  assert.equal(sha256, sha256Buf(data));

  const chunks = [];
  const r = await streamFile(src, { offset: 0, chunkSize: 4096, onChunk: async (c, pos) => chunks.push({ len: c.length, pos }) });
  assert.equal(r.bytesSent, data.length);
  assert.equal(chunks.length, Math.ceil(data.length / 4096));

  const dest = path.join(dir, 'b.bin');
  let got = 0;
  await streamFile(src, { offset: 0, chunkSize: 8192, onChunk: async (c) => { writeAt(dest, got, c); got += c.length; } });
  assert.equal(await sha256File(dest).then((x) => x.sha256), sha256);

  // 断点续传：只发后半段
  const half = Math.floor(data.length / 2);
  const partial = path.join(dir, 'partial.bin');
  fs.writeFileSync(partial, data.subarray(0, half));
  assert.equal(resumeOffset(partial, size), half);
  const r2 = await streamFile(src, { offset: half, chunkSize: 8192, onChunk: async (c, pos) => writeAt(partial, pos, c) });
  assert.equal(r2.bytesSent, size - half);
  assert.equal(await sha256File(partial).then((x) => x.sha256), sha256);
  assert.equal(resumeOffset(path.join(dir, 'nope'), size), 0);
});

test('传输辅助：相对路径按对端家目录解析', () => {
  assert.equal(resolveRemotePath('x.txt', '/home/u'), '/home/u/x.txt');
  assert.equal(resolveRemotePath('/data/x', '/home/u'), '/data/x');
  assert.throws(() => resolveRemotePath(''), (e) => e.code === 'E_INTERNAL');
});

test('局域网发现：报文编解码', () => {
  assert.deepEqual(parsePacket(encodeQuery('abcd')), { type: 'query', fp: 'abcd' });
  const ans = parsePacket(encodeAnswer({ name: 'pc', fp: 'abcd', port: 47820, platform: 'linux' }));
  assert.deepEqual(ans, { type: 'answer', name: 'pc', fp: 'abcd', port: 47820, platform: 'linux' });
  assert.equal(parsePacket('random garbage'), null);
  assert.equal(parsePacket('DSHLINK!|not-json'), null);
});
