import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../src/daemon.js';
import { SpillStore } from '../src/spill.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('压力：日志洪泛 3MB 触发 256KB 截断并完整落盘，可再取回', async (t) => {
  const dir = tmp('dsh-flood-');
  const d = new Daemon({ dir, device: { name: 'pc' }, log: () => {} });
  t.after(() => d.stop());
  const node = process.execPath;
  const r = await d.invoke('exec', {
    peer: 'self',
    shell: 'shell',
    cmd: `${JSON.stringify(node)} -e "process.stdout.write('x'.repeat(3000000))"`,
    timeoutMs: 20000
  });
  assert.equal(r.truncated, true);
  assert.equal(Buffer.byteLength(r.stdout), 256 * 1024);
  assert.ok(r.output_id, '应有落盘 id');
  const spill = d.spill.get(r.output_id);
  assert.equal(spill.data.length, 3_000_000);
  assert.equal(r.note, '输出可能含凭据');
});

test('压力：后台任务日志洪泛超过任务输出上限被终止（不写满磁盘）', async (t) => {
  const dir = tmp('dsh-floodjob-');
  const d = new Daemon({
    dir,
    device: { name: 'pc' },
    log: () => {},
    jobs: undefined
  });
  // 用很小的上限单独构造一个 JobManager 覆盖默认值
  const { JobManager } = await import('../src/jobs.js');
  d.jobs.stop();
  d.jobs = new JobManager({ dir: path.join(dir, 'jobs'), pollMs: 100, maxOutputBytes: 200_000 });
  t.after(() => d.stop());
  const node = process.execPath;
  const j = await d.invoke('exec', {
    peer: 'self',
    shell: 'shell',
    bg: true,
    cmd: `${JSON.stringify(node)} -e "const b=Buffer.alloc(65536,120); setInterval(()=>process.stdout.write(b),5)"`
  });
  let st;
  for (let i = 0; i < 80; i++) {
    await sleep(100);
    st = await d.invoke('job', { peer: 'self', job_id: j.job_id, action: 'status' });
    if (st.state !== 'running') break;
  }
  assert.equal(st.state, 'killed');
  assert.match(st.note, /输出超过上限/);
});

test('压力：100 次断线重连风暴后连接与调用仍正常', async (t) => {
  const a = new Daemon({ dir: tmp('dsh-a-'), device: { name: 'pc' }, log: () => {} });
  const b = new Daemon({
    dir: tmp('dsh-b-'), device: { name: 'phone' }, log: () => {},
    reconnect: { baseMs: 5, maxMs: 20, maxAttempts: 1000 }
  });
  await a.start({ host: '127.0.0.1', port: 0 });
  const offer = await a.createOffer({ ip: '127.0.0.1' });
  await b.connectTo({ host: '127.0.0.1', port: a.port, code: offer.code });
  t.after(() => { a.stop(); b.stop(); });

  const waitOnline = async () => {
    for (let i = 0; i < 400; i++) {
      const p = b.listPeers().peers.find((x) => x.fp === a.identity.fp);
      const serverSide = [...a.server.sessions].some((s) => !s.closed);
      if (p?.online && serverSide) return true;
      await sleep(5);
    }
    return false;
  };

  for (let i = 0; i < 100; i++) {
    const sess = [...a.server.sessions][0];
    assert.ok(sess, `第 ${i} 次：服务端应存在会话`);
    sess.close('storm');
    const ok = await waitOnline();
    assert.equal(ok, true, `第 ${i} 次重连超时`);
  }
  const r = await b.invoke('exec', { peer: a.identity.fp, shell: 'shell', cmd: 'echo storm-ok' });
  assert.equal(r.stdout.trim(), 'storm-ok');
});

test('压力：落盘配额淘汰 + 并发 8 条远程请求无串结果', async (t) => {
  const a = new Daemon({ dir: tmp('dsh-a-'), device: { name: 'pc' }, log: () => {} });
  const b = new Daemon({ dir: tmp('dsh-b-'), device: { name: 'phone' }, log: () => {} });
  await a.start({ host: '127.0.0.1', port: 0 });
  const offer = await a.createOffer({ ip: '127.0.0.1' });
  await b.connectTo({ host: '127.0.0.1', port: a.port, code: offer.code });
  t.after(() => { a.stop(); b.stop(); });

  // 落盘配额：小配额下放入多个大文件，最早被淘汰
  const sd = tmp('spill-');
  const store = new SpillStore({ dir: sd, quota: 1000, ttl: 1e9 });
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(store.put(Buffer.alloc(400, i)).id);
  assert.equal(store.stat(ids[0]), null);
  assert.ok(store.stat(ids[4]));

  // 8 并发
  const res = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      b.invoke('exec', { peer: a.identity.fp, shell: 'shell', cmd: `printf 'tag-%s' ${i}` })
    )
  );
  res.forEach((r, i) => assert.equal(r.stdout, `tag-${i}`));
});

test('压力：长任务（2s）后台运行期间查询不阻塞、完成后输出完整', async (t) => {
  const { Daemon: D } = await import('../src/daemon.js');
  const d = new D({ dir: tmp('dsh-long-'), device: { name: 'pc' }, log: () => {} });
  t.after(() => d.stop());
  const j = await d.invoke('exec', { peer: 'self', shell: 'shell', bg: true, cmd: 'sleep 2; echo long-done' });
  const t0 = Date.now();
  // 运行中立刻查状态，应快速返回 running
  const st = await d.invoke('job', { peer: 'self', job_id: j.job_id, action: 'status' });
  assert.equal(st.state, 'running');
  assert.ok(Date.now() - t0 < 1000);
  let fin;
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    fin = await d.invoke('job', { peer: 'self', job_id: j.job_id, action: 'status' });
    if (fin.state !== 'running') break;
  }
  assert.equal(fin.state, 'done');
  assert.ok(fin.duration_ms >= 1900);
  const out = await d.invoke('job', { peer: 'self', job_id: j.job_id, action: 'output' });
  assert.match(out.stdout, /long-done/);
});
