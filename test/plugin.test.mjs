import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../src/daemon.js';
import { createPlugin, TOOL_NAMES } from '../src/plugin.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('插件：暴露 11 个工具，名称与方案一致', () => {
  const d = new Daemon({ dir: tmp('dsh-p-'), device: { name: 'pc' }, log: () => {} });
  const plugin = createPlugin({ daemon: d });
  assert.deepEqual(plugin.tools.map((t) => t.name), TOOL_NAMES);
  assert.equal(plugin.tools.length, 11);
  for (const t of plugin.tools) {
    assert.equal(typeof t.description, 'string');
    assert.equal(t.parameters.type, 'object');
    assert.equal(typeof t.handler, 'function');
    assert.equal(typeof plugin.handlers[t.name], 'function');
  }
  assert.equal(plugin.manifest.name, 'dsh-link');
  assert.equal(plugin.manifest.protocol, 1);
  d.stop();
});

test('插件：pair_offer / pair_accept(payload) 配对后 exec / fs / info / transfer / job / list / unpair', async (t) => {
  const a = new Daemon({ dir: tmp('dsh-a-'), device: { name: 'pc' }, log: () => {}, askApproval: async () => true });
  const b = new Daemon({ dir: tmp('dsh-b-'), device: { name: 'phone' }, log: () => {}, askApproval: async () => true });
  await a.start({ host: '127.0.0.1', port: 0 });
  t.after(() => { a.stop(); b.stop(); });
  const pa = createPlugin({ daemon: a });
  const pb = createPlugin({ daemon: b });

  const offer = await pa.handlers.peer_pair_offer({ ip: '127.0.0.1' });
  assert.match(offer.code, /^\d{6}$/);
  assert.match(offer.payload, /^dshlink:\/\//);

  const paired = await pb.handlers.peer_pair_accept({ payload: offer.payload });
  assert.equal(paired.paired, true);
  assert.equal(paired.fp, a.identity.fp);

  // 列表
  const list = await pb.handlers.peer_list({});
  assert.equal(list.peers.length, 1);
  assert.equal(list.peers[0].name, 'pc');
  assert.equal(list.peers[0].online, true);

  // exec
  const r = await pb.handlers.peer_exec({ peer: a.identity.fp, shell: 'shell', cmd: 'echo plugin-exec' });
  assert.equal(r.stdout.trim(), 'plugin-exec');

  // fs
  const tmpFile = path.join(tmp('f-'), 'x.txt');
  fs.writeFileSync(tmpFile, 'file-content');
  const fsRes = await pb.handlers.peer_fs({ peer: a.identity.fp, kind: 'read', path: tmpFile });
  assert.equal(fsRes.output, 'file-content');

  // info（只取 storage 节）
  const info = await pb.handlers.peer_info({ peer: a.identity.fp, sections: 'storage' });
  assert.ok(info.sections.storage.text.includes('/'));

  // transfer pull
  const dest = path.join(tmp('t-'), 'x.txt');
  const tr = await pb.handlers.peer_transfer({ peer: a.identity.fp, direction: 'pull', path: tmpFile, dest });
  assert.equal(tr.verified, true);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'file-content');

  // bg job + peer_job
  const job = await pb.handlers.peer_exec({ peer: a.identity.fp, shell: 'shell', cmd: 'echo job-plugin', bg: true });
  let st;
  for (let i = 0; i < 40; i++) {
    st = await pb.handlers.peer_job({ peer: a.identity.fp, job_id: job.job_id, action: 'status' });
    if (st.state !== 'running') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(st.state, 'done');
  const out = await pb.handlers.peer_job({ peer: a.identity.fp, job_id: job.job_id, action: 'output' });
  assert.match(out.stdout, /job-plugin/);

  // unpair
  const unp = await pb.handlers.peer_unpair({ peer: a.identity.fp });
  assert.equal(unp.unpair, a.identity.fp);
  assert.equal((await pb.handlers.peer_list({})).peers.length, 0);
});

test('插件：手输 host + code 配对（TOFU），参数缺失报错', async (t) => {
  const a = new Daemon({ dir: tmp('dsh-a-'), device: { name: 'pc' }, log: () => {} });
  const b = new Daemon({ dir: tmp('dsh-b-'), device: { name: 'phone' }, log: () => {} });
  await a.start({ host: '127.0.0.1', port: 0 });
  t.after(() => { a.stop(); b.stop(); });
  const offer = await a.createOffer({ ip: '127.0.0.1' });
  const pb = createPlugin({ daemon: b });
  const r = await pb.handlers.peer_pair_accept({ host: '127.0.0.1', port: a.port, code: offer.code });
  assert.equal(r.paired, true);
  await assert.rejects(pb.handlers.peer_exec({ peer: 'self' }), /缺少参数: cmd/);
  await assert.rejects(pb.handlers.peer_pair_accept({ payload: 'not-a-payload' }), /无法解析配对载荷/);
});


test('插件：peer_link 开关 + 配对二维码图片；pair_offer 未启动时自动拉起监听', async (t) => {
  const a = new Daemon({ dir: tmp('dsh-link-'), device: { name: 'pc' }, log: () => {} });
  const b = new Daemon({ dir: tmp('dsh-link-'), device: { name: 'phone' }, log: () => {} });
  t.after(() => { a.stop(); b.stop(); });
  const pa = createPlugin({ daemon: a });
  const pb = createPlugin({ daemon: b });

  assert.equal((await pa.handlers.peer_link({ action: 'status' })).running, false);
  const on = await pa.handlers.peer_link({ action: 'on', port: 0, discovery: false, ip: '127.0.0.1' });
  assert.equal(on.running, true);
  assert.ok(on.port > 0);
  assert.match(on.code, /^\d{6}$/);
  assert.match(on.payload, /^dshlink:\/\//);
  assert.ok(fs.existsSync(on.qr_png));
  assert.deepEqual(fs.readFileSync(on.qr_png).subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal((await pa.handlers.peer_link({ action: 'status' })).running, true);

  // 扫码路径：直接用载荷配对
  const paired = await pb.handlers.peer_pair_accept({ payload: on.payload });
  assert.equal(paired.paired, true);
  assert.equal(paired.fp, a.identity.fp);

  // 再关掉
  assert.equal((await pa.handlers.peer_link({ action: 'off' })).running, false);
  assert.equal((await pa.handlers.peer_link({ action: 'status' })).running, false);
  a.stop();
  b.stop();
});

test('插件：pair_offer 在监听关闭时自动启动并返回二维码；pair_accept 走 host + code', async (t) => {
  const a = new Daemon({ dir: tmp('dsh-auto-'), device: { name: 'pc' }, log: () => {} });
  const b = new Daemon({ dir: tmp('dsh-auto-'), device: { name: 'phone' }, log: () => {} });
  t.after(() => { a.stop(); b.stop(); });
  const pa = createPlugin({ daemon: a });
  const pb = createPlugin({ daemon: b });

  const offer = await pa.handlers.peer_pair_offer({ ip: '127.0.0.1', port: 0 });
  assert.equal(a.running, true);
  assert.ok(fs.existsSync(offer.qr_png));
  const port = a.port;
  const r = await pb.handlers.peer_pair_accept({ host: '127.0.0.1', port, code: offer.code });
  assert.equal(r.paired, true);
  assert.equal(r.fp, a.identity.fp);
});
