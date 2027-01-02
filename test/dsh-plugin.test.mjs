import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer from 'react-test-renderer';
import { apply } from '../dsh/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function makeCtx() {
  const state = { route: null, tools: [], cleanups: [] };
  const ctx = {
    logger: { info: () => {} },
    get(name) {
      if (name === 'webServer') {
        return {
          register(route) {
            state.route = route;
            return () => {
              state.route = null;
            };
          }
        };
      }
      if (name === 'tools') {
        return {
          register(def) {
            state.tools.push(def);
            return () => {};
          }
        };
      }
      return null;
    },
    effect(fn) {
      const out = fn();
      if (typeof out === 'function') {
        state.cleanups.push(out);
      } else if (out && typeof out.next === 'function') {
        let step = out.next();
        while (!step.done) step = out.next();
      }
      return () => {};
    }
  };
  return { ctx, state };
}

async function listen(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => srv.close(resolve))
  };
}

function makeClient(server) {
  async function api(method, sub, body, { guard = true } = {}) {
    const headers = {};
    if (guard) headers['x-dsh-link'] = '1';
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(server.base + '/dsh-link/api' + sub, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    return { status: res.status, body: await res.json() };
  }
  return {
    state: () => api('GET', '/state'),
    post: (sub, body = {}) => api('POST', sub, body),
    raw: api
  };
}

test('DSH 插件宿主：页面 API 开关、二维码、载荷配对、换码、解绑与守卫', async (t) => {
  const aCtx = makeCtx();
  const bCtx = makeCtx();
  apply(aCtx.ctx, { dir: tmp('dsh-page-a-'), name: 'panel-a' });
  apply(bCtx.ctx, { dir: tmp('dsh-page-b-'), name: 'panel-b' });
  assert.equal(aCtx.state.route.path, '/dsh-link/api');
  assert.equal(aCtx.state.route.kind, 'prefix');
  assert.equal(aCtx.state.tools.length, 11);
  assert.ok(aCtx.state.tools.some((d) => d.name === 'peer_link' && typeof d.execute === 'function'));

  const aSrv = await listen(aCtx.state.route.handler);
  const bSrv = await listen(bCtx.state.route.handler);
  t.after(async () => {
    await aSrv.close();
    await bSrv.close();
    for (const fn of [...aCtx.state.cleanups, ...bCtx.state.cleanups]) {
      try {
        fn();
      } catch {}
    }
  });
  const A = makeClient(aSrv);
  const B = makeClient(bSrv);

  // 未开启状态 + 无守卫头拒绝
  const st0 = await A.state();
  assert.equal(st0.status, 200);
  assert.equal(st0.body.ok, true);
  assert.equal(st0.body.running, false);
  assert.equal(st0.body.offer, null);
  const denied = await A.raw('GET', '/state', undefined, { guard: false });
  assert.equal(denied.status, 403);

  // 一键开启（临时端口，避免与其他测试冲突；默认开局域网发现）
  const on = await A.post('/on', { port: 0, ip: '127.0.0.1' });
  assert.equal(on.body.ok, true);
  assert.equal(on.body.running, true);
  assert.ok(on.body.port > 0);
  assert.match(on.body.offer.code, /^\d{6}$/);
  assert.match(on.body.offer.payload, /^dshlink:\/\/127\.0\.0\.1:/);
  assert.match(on.body.offer.qr_svg, /^<svg /);
  assert.ok(on.body.offer.expires_at > Date.now());

  // 另一台用载荷（扫码内容）配对
  const paired = await B.post('/pair', { payload: on.body.offer.payload });
  assert.equal(paired.body.ok, true);
  assert.equal(paired.body.paired, true);
  assert.equal(paired.body.peer.name, 'panel-a');
  assert.equal(paired.body.state.trusted.length, 1);
  assert.equal(paired.body.state.trusted[0].online, true);
  assert.equal(paired.body.state.trusted[0].name, 'panel-a');

  // A 侧也能看到 B 在线
  const aState = await A.state();
  assert.equal(aState.body.trusted.length, 1);
  assert.equal(aState.body.trusted[0].online, true);
  assert.equal(aState.body.online_count, 1);

  // 局域网发现（组播不可用时只校验返回结构）
  const disc = await B.post('/discover', { timeoutMs: 600 });
  assert.equal(disc.body.ok, true);
  assert.ok(Array.isArray(disc.body.peers));

  // 换码：旧码作废、新码与二维码刷新
  const ref = await A.post('/refresh', {});
  assert.equal(ref.body.ok, true);
  assert.notEqual(ref.body.offer.code, on.body.offer.code);
  assert.notEqual(ref.body.offer.payload, on.body.offer.payload);
  assert.match(ref.body.offer.qr_svg, /^<svg /);

  // 输错码：业务错误以 ok:false 返回而不是 500（第三台未配对设备）
  const cCtx = makeCtx();
  apply(cCtx.ctx, { dir: tmp('dsh-page-c-'), name: 'panel-c' });
  const cSrv = await listen(cCtx.state.route.handler);
  t.after(async () => {
    await cSrv.close();
    for (const fn of cCtx.state.cleanups) {
      try {
        fn();
      } catch {}
    }
  });
  const C = makeClient(cSrv);
  const bad = await C.post('/pair', { host: '127.0.0.1', port: on.body.port, code: '000000' });
  assert.equal(bad.status, 200);
  assert.equal(bad.body.ok, false);
  assert.match(bad.body.code || '', /^E_/);

  // 解绑：双向撤销
  const bFp = aState.body.trusted[0].fp;
  const unp = await A.post('/unpair', { peer: bFp });
  assert.equal(unp.body.ok, true);
  assert.equal(unp.body.state.trusted.length, 0);
  await new Promise((r) => setTimeout(r, 80));
  const bAfter = await B.state();
  assert.equal(bAfter.body.trusted.length, 0);

  // 关闭
  const off = await A.post('/off', {});
  assert.equal(off.body.ok, true);
  assert.equal(off.body.running, false);
  assert.equal(off.body.offer, null);
});

test('DSH 插件宿主：默认 47820 被占用时自动退回临时端口', async (t) => {
  const blocker = http.createServer((_req, res) => res.end('x'));
  await new Promise((resolve) => blocker.listen(0, '0.0.0.0', resolve));
  const busyPort = blocker.address().port;
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const { ctx, state } = makeCtx();
  apply(ctx, { dir: tmp('dsh-page-busy-'), name: 'busy-host' });
  const srv = await listen(state.route.handler);
  t.after(async () => {
    await srv.close();
    for (const fn of state.cleanups) {
      try {
        fn();
      } catch {}
    }
  });
  const c = makeClient(srv);
  const on = await c.post('/on', { port: busyPort, ip: '127.0.0.1', discovery: false });
  assert.equal(on.body.ok, true);
  assert.equal(on.body.running, true);
  assert.notEqual(on.body.port, busyPort);
  assert.ok(on.body.port > 0);
  await c.post('/off', {});
});

test('DSH 客户端 bundle：lazy-CJS 契约、settings.section 注册与首屏渲染', async () => {
  const code = fs.readFileSync(path.join(root, 'dsh', 'client.js'), 'utf8');
  let captured = null;
  const injected = [];
  const styleStub = { id: '', textContent: '' };
  const documentStub = {
    getElementById: (id) => (styleStub.id === id ? styleStub : null),
    createElement: () => styleStub,
    head: { append: (el) => injected.push(el) },
    body: { appendChild: () => {}, removeChild: () => {} }
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) {
          captured = def;
        }
      }
    },
    document: documentStub,
    navigator: {},
    fetch: async () => {
      throw new Error('fetch not expected during SSR');
    },
    setInterval,
    clearInterval,
    console
  };
  vm.runInNewContext(code, sandbox, { filename: 'dsh/client.js' });
  assert.ok(captured, 'bundle 应调用 window.__ModuleLoader__.load');
  assert.equal(captured.id, 'dsh-link');
  assert.equal(typeof captured.factory, 'function');

  const plugin = captured.factory((name) => {
    if (name === 'react') return React;
    throw new Error('unexpected require: ' + name);
  });
  assert.equal(plugin.name, 'dsh-link');
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale']);

  let dict = null;
  let registered = null;
  const ctx = {
    effect(fn) {
      const out = fn();
      return typeof out === 'function' ? out : () => {};
    },
    locale: {
      register: (_ns, d) => {
        dict = d;
        return () => {};
      },
      bind: () => (k) => (dict && (dict.zh[k] || dict.en[k])) || k
    },
    slots: {
      inject(name, fn) {
        assert.equal(name, 'settings.section');
        const out = fn();
        if (out && typeof out.next === 'function') {
          let step = out.next();
          while (!step.done) step = out.next();
        }
      },
      register(opts, Component) {
        registered = { opts, Component };
        return () => {};
      }
    }
  };
  plugin.apply(ctx);
  assert.ok(dict && dict.zh && dict.en);
  assert.ok(registered);
  assert.equal(registered.opts.name, 'settings.section');
  assert.equal(registered.opts.id, 'dsh-link');
  assert.equal(registered.opts.module, 'dsh-link');
  assert.equal(registered.opts.label(), '设备直连');
  assert.equal(registered.opts.inject().t('startBtn'), '一键开启直连');

  const html = renderToStaticMarkup(React.createElement(registered.Component, { t: registered.opts.inject().t }));
  assert.match(html, /dshlink-root/);
  assert.match(html, /正在读取直连状态/);
  assert.ok(injected.length >= 1 && injected[0].id === 'dshlink-style');
});


test('DSH 客户端 bundle：交互流程（一键开启 → 显示二维码/码 → 扫描附近 → 输码配对）', async (t) => {
  const { act } = TestRenderer;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const code = fs.readFileSync(path.join(root, 'dsh', 'client.js'), 'utf8');
  let captured = null;
  const styleStub = { id: '', textContent: '' };
  const documentStub = {
    getElementById: (id) => (styleStub.id === id ? styleStub : null),
    createElement: () => styleStub,
    head: { append: () => {} },
    body: { appendChild: () => {}, removeChild: () => {} }
  };
  const calls = [];
  const fp = 'aaaa-bbbb-cccc-dddd';
  const OFFER = {
    code: '123456',
    payload: `dshlink://127.0.0.1:47820?t=tok&fp=${fp}`,
    expires_at: Date.now() + 300000,
    qr_svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>'
  };
  const STATE0 = {
    ok: true,
    running: false,
    port: null,
    fp,
    platform: 'linux',
    device: 'pc',
    ip: '127.0.0.1',
    local_ips: ['127.0.0.1'],
    offer: null,
    trusted: [],
    online_count: 0,
    external: null
  };
  const STATE1 = { ...STATE0, running: true, port: 47820, offer: OFFER };
  const STATE2 = {
    ...STATE1,
    trusted: [{ fp: 'eeee-ffff-0000-1111', name: 'peer-x', online: true, address: '127.0.0.1:47820', platform: 'android' }],
    online_count: 1
  };
  const fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method, body });
    const sub = String(url).replace('/dsh-link/api', '');
    let out;
    if (sub === '/state') out = STATE0;
    else if (sub === '/on') out = STATE1;
    else if (sub === '/discover') out = { ok: true, peers: [{ name: 'phone-near', platform: 'android', address: '127.0.0.1', port: 47999, fp: 'dddd-eeee' }] };
    else if (sub === '/pair') out = { ok: true, paired: true, peer: { name: 'peer-x' }, state: STATE2 };
    else out = { ok: false, error: 'unexpected ' + sub };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(out) });
  };
  const sandbox = {
    window: { __ModuleLoader__: { load: (def) => { captured = def; } } },
    document: documentStub,
    navigator: {},
    fetch: fetchImpl,
    setInterval,
    clearInterval,
    console
  };
  vm.runInNewContext(code, sandbox, { filename: 'dsh/client.js' });
  const plugin = captured.factory((name) => {
    if (name === 'react') return React;
    throw new Error('unexpected require: ' + name);
  });
  let dict = null;
  let registered = null;
  const ctx = {
    effect: (fn) => {
      const out = fn();
      return typeof out === 'function' ? out : () => {};
    },
    locale: {
      register: (_ns, d) => {
        dict = d;
        return () => {};
      },
      bind: () => (k) => (dict && (dict.zh[k] || dict.en[k])) || k
    },
    slots: {
      inject: (_name, fn) => {
        const out = fn();
        if (out && typeof out.next === 'function') {
          let step = out.next();
          while (!step.done) step = out.next();
        }
      },
      register: (opts, Component) => {
        registered = { opts, Component };
        return () => {};
      }
    }
  };
  plugin.apply(ctx);
  const tr = registered.opts.inject().t;
  const texts = (node) => {
    if (node === null || node === undefined) return '';
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(texts).join('');
    return texts(node.children);
  };
  let renderer;
  let mounted = true;
  t.after(async () => {
    if (mounted && renderer) {
      try {
        await act(async () => {
          renderer.unmount();
        });
      } catch {}
    }
  });
  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(registered.Component, { t: tr }));
  });
  await flush();
  const tree = renderer.root;
  const buttons = () => tree.findAllByType('button');
  const button = (label) => buttons().find((b) => texts(b) === label);
  const inputs = () => tree.findAllByType('input');

  assert.ok(button('一键开启直连'), '未开启时应显示一键开启按钮');
  await act(async () => {
    button('一键开启直连').props.onClick();
  });
  await flush();
  assert.ok(renderer.toJSON() && texts(tree).includes('扫码或输码配对'), '开启后应显示二维码卡片');
  assert.ok(texts(tree).includes('123 456'), '应显示格式化后的 6 位码');
  const qrNode = tree.findAll((n) => n.props && n.props.className === 'dshlink-qr')[0];
  assert.ok(qrNode && String(qrNode.props.dangerouslySetInnerHTML?.__html || '').includes('<svg'), '应渲染二维码 SVG');
  assert.ok(calls.some((c) => c.url === '/dsh-link/api/on' && c.method === 'POST'));

  await act(async () => {
    button('扫描附近').props.onClick();
  });
  await flush();
  assert.ok(texts(tree).includes('phone-near'), '扫描结果应列出附近设备');
  await act(async () => {
    button('配对').props.onClick();
  });
  const codeInput = inputs().find((i) => i.props.placeholder === '6 位码');
  assert.ok(codeInput, '应出现配对码输入框');
  await act(async () => {
    codeInput.props.onChange({ target: { value: '654321' } });
  });
  await act(async () => {
    button('配对').props.onClick();
  });
  await flush();
  const pairCall = calls.find((c) => c.url === '/dsh-link/api/pair');
  assert.deepEqual(pairCall.body, { host: '127.0.0.1', port: 47999, code: '654321' });
  assert.ok(texts(tree).includes('已配对设备 (1)'), '配对成功后应刷新已配对列表');
  assert.ok(texts(tree).includes('peer-x'), '应显示新配对设备');
  await act(async () => {
    renderer.unmount();
  });
  mounted = false;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
});
