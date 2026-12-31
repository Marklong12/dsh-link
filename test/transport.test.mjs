import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIdentity, fingerprint, TrustStore } from '../src/identity.js';
import { ensureCert } from '../src/transport/tls.js';
import { startServer, connect } from '../src/transport/link.js';
import { LinkError } from '../src/errors.js';

const CODE = '246810';

async function boot(handlers = {}) {
  const serverId = createIdentity();
  const trust = new TrustStore();
  const tls = await ensureCert(fs.mkdtempSync(path.join(os.tmpdir(), 'dshlink-tls-')));
  const srv = await startServer({
    identity: serverId,
    trust,
    tls,
    host: '127.0.0.1',
    port: 0,
    authorize: (hello) => {
      if (hello.pair?.mode !== 'code' || hello.pair.code !== CODE) {
        throw new LinkError('E_PAIR_EXPIRED', 'bad code');
      }
    },
    onRequest: handlers.server || null
  });
  return { srv, serverId, trust };
}

test('传输：配对码握手、加密请求、双向调用与流式 chunk', async (t) => {
  const { srv, serverId, trust: serverTrust } = await boot({
    server: async (method, params, { chunk }) => {
      if (method === 'echo') return { echo: params.x };
      if (method === 'stream') {
        chunk('stdout', 'a');
        chunk('stdout', 'b');
        return { done: true };
      }
      throw new LinkError('E_INTERNAL', 'unknown');
    }
  });
  let session;
  t.after(() => {
    session?.close();
    srv.close();
  });

  const clientId = createIdentity();
  const trust = new TrustStore();
  session = await connect({
    url: `wss://127.0.0.1:${srv.port}`,
    identity: clientId,
    trust,
    expectedFp: serverId.fp,
    pair: { mode: 'code', code: CODE },
    onRequest: async (method) => ({ pongFrom: 'client', method })
  });

  assert.deepEqual(await session.request('echo', { x: 42 }), { echo: 42 });

  const chunks = [];
  const s = await session.request('stream', {}, { onChunk: (stream, data) => chunks.push([stream, data]) });
  assert.deepEqual(chunks, [['stdout', 'a'], ['stdout', 'b']]);
  assert.deepEqual(s, { done: true });

  // 反向调用：服务端通过已建立的会话调客户端
  const serverSession = [...srv.sessions][0];
  const back = await serverSession.request('something', { n: 1 });
  assert.equal(back.pongFrom, 'client');

  // 客户端 pin 了服务端身份；服务端 pin 了客户端身份
  assert.equal(trust.verify(fingerprint(serverId.pub), serverId.pub), true);
  assert.ok(serverTrust.entries[fingerprint(clientId.pub)]);
  assert.ok(serverTrust.entries[fingerprint(clientId.pub)].fp);

  // 错误方法返回结构化错误码
  await assert.rejects(session.request('nope', {}), (e) => e.code === 'E_INTERNAL');
});

test('传输：断开后 pending 请求收到 E_DISCONNECTED', async (t) => {
  const { srv } = await boot({
    server: () => new Promise(() => {}) // 永不回应
  });
  const session = await connect({
    url: `wss://127.0.0.1:${srv.port}`,
    identity: createIdentity(),
    trust: new TrustStore(),
    pair: { mode: 'code', code: CODE }
  });
  t.after(() => srv.close());
  const p = session.request('hang', {});
  [...srv.sessions][0].close('test-close');
  await assert.rejects(p, (e) => e.code === 'E_DISCONNECTED');
});

test('传输：配对码错误被拒', async (t) => {
  const { srv } = await boot();
  t.after(() => srv.close());
  await assert.rejects(
    connect({
      url: `wss://127.0.0.1:${srv.port}`,
      identity: createIdentity(),
      trust: new TrustStore(),
      pair: { mode: 'code', code: '000000' }
    }),
    (e) => e.code === 'E_PAIR_EXPIRED'
  );
});

test('传输：二维码 fp 不一致拒绝（带外指纹校验）', async (t) => {
  const { srv } = await boot();
  t.after(() => srv.close());
  await assert.rejects(
    connect({
      url: `wss://127.0.0.1:${srv.port}`,
      identity: createIdentity(),
      trust: new TrustStore(),
      expectedFp: '0000-0000-0000-0000',
      pair: { mode: 'code', code: CODE }
    }),
    (e) => e.code === 'E_APPROVAL_DENIED'
  );
});

test('传输：未带配对码首次连接被拒', async (t) => {
  const { srv, serverId } = await boot();
  t.after(() => srv.close());
  await assert.rejects(
    connect({ url: `wss://127.0.0.1:${srv.port}`, identity: createIdentity(), trust: new TrustStore(), expectedFp: serverId.fp }),
    (e) => e.code === 'E_PAIR_EXPIRED'
  );
});

test('传输：同一对端第二次连接（已 pin）可免配对码接入', async (t) => {
  // 真实 daemon 里 authorize 会对已 pin 的 pub 放行；这里直接验证客户端侧能完成握手与校验
  const serverId = createIdentity();
  const srvTrust = new TrustStore();
  const tls = await ensureCert(fs.mkdtempSync(path.join(os.tmpdir(), 'dshlink-tls-')));
  const srv = await startServer({
    identity: serverId,
    trust: srvTrust,
    tls,
    host: '127.0.0.1',
    port: 0,
    authorize: (hello, ctx) => {
      // 已 pin 的设备不再要求配对码
      if (srvTrust.entries[ctx.fp]) return;
      if (hello.pair?.mode !== 'code' || hello.pair.code !== CODE) throw new LinkError('E_PAIR_EXPIRED', 'bad code');
    },
    onRequest: async (m, p) => ({ m, p })
  });
  t.after(() => srv.close());

  const clientId = createIdentity();
  const trust = new TrustStore();
  const first = await connect({
    url: `wss://127.0.0.1:${srv.port}`, identity: clientId, trust, expectedFp: serverId.fp,
    pair: { mode: 'code', code: CODE }
  });
  first.close();

  const second = await connect({ url: `wss://127.0.0.1:${srv.port}`, identity: clientId, trust, expectedFp: serverId.fp });
  t.after(() => second.close());
  assert.ok(srvTrust.entries[fingerprint(clientId.pub)]);
});
