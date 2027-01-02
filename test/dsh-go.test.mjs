import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PANEL_ID,
  STRIP_ID,
  langOf,
  supportsForms,
  modelOf,
  buildView,
  makeDshGoApp,
  installDshGo
} from '../dsh/go.js';
import { inject as hostInject } from '../dsh/index.js';

const FULL_COMPONENTS = ['form', 'textField', 'stack', 'callout', 'list', 'image', 'metric', 'actions', 'confirm'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makePanel(initial = {}) {
  const calls = { start: [], stop: 0, refresh: 0, pair: [], discover: 0, unpair: [] };
  const panel = {
    calls,
    peers: [],
    snap: {
      running: false,
      port: 0,
      ip: '192.168.1.5',
      fp: 'abcd1234',
      platform: 'android-proot',
      trusted: [],
      online_count: 0,
      offer: null,
      ...initial
    },
    async state() {
      return JSON.parse(JSON.stringify(this.snap));
    },
    async start(o) {
      calls.start.push(o);
      this.snap.running = true;
      this.snap.port = o.port;
      this.snap.offer = {
        code: '123456',
        payload: 'dshlink://' + 'A'.repeat(24),
        expires_at: Date.now() + 120000
      };
    },
    async stop() {
      calls.stop++;
      this.snap.running = false;
      this.snap.port = 0;
      this.snap.offer = null;
    },
    async refresh() {
      calls.refresh++;
    },
    async discover(o) {
      calls.discover++;
      calls.discoverOpts = o;
      return { peers: this.peers };
    },
    async pair(o) {
      calls.pair.push(o);
      if (this.pairError) throw this.pairError;
      if (this.pairResult) return this.pairResult;
      return { peer: { name: '对方手机' } };
    },
    async unpair(o) {
      calls.unpair.push(o);
      if (this.snap.trusted) this.snap.trusted = this.snap.trusted.filter((t) => t.fp !== o.peer);
    }
  };
  return panel;
}

function findTypes(node, types, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) findTypes(n, types, out);
    return out;
  }
  if (types.includes(node.type)) out.push(node);
  if (node.children) findTypes(node.children, types, out);
  if (node.items) findTypes(node.items, types, out);
  return out;
}

test('语言与能力：langOf / supportsForms', () => {
  assert.equal(langOf('zh-CN'), 'zh');
  assert.equal(langOf('ZH'), 'zh');
  assert.equal(langOf('en-US'), 'en');
  assert.equal(langOf(undefined), 'en');
  assert.equal(supportsForms({}), false);
  assert.equal(supportsForms({ components: ['form'] }), false);
  assert.equal(supportsForms({ components: FULL_COMPONENTS }), true);
});

test('modelOf：快照收成 JSON 安全模型，二维码只匹配当前载荷', () => {
  const offer = { code: '032570', payload: 'dshlink://p', expires_at: Date.now() + 125000 };
  const store = {
    snap: {
      running: true,
      port: 47820,
      ip: '192.168.1.5',
      fp: 'abcd',
      platform: 'android-proot',
      offer,
      trusted: [{ fp: 'a' }, { fp: 'b' }],
      online_count: 1
    },
    qr: { payload: offer.payload, dataUrl: 'data:image/png;base64,xx' },
    error: null
  };
  const m = modelOf(store, 'zh-CN');
  assert.equal(m.running, true);
  assert.equal(m.port, 47820);
  assert.equal(m.code, '032570');
  assert.equal(m.payload, 'dshlink://p');
  assert.equal(m.address, '192.168.1.5:47820');
  assert.equal(m.qr, 'data:image/png;base64,xx');
  assert.equal(m.trustedCount, 2);
  assert.equal(m.onlineCount, 1);
  assert.match(m.expires, /^2:0[0-5]$/);
  assert.match(m.expiresText, /^有效期剩余 2:0[0-5]$/);
  assert.equal(modelOf({ ...store, qr: { payload: 'other', dataUrl: 'x' } }, 'zh-CN').qr, '');
  const off = modelOf({ snap: { running: false, ip: '1.2.3.4' } }, 'en');
  assert.equal(off.running, false);
  assert.equal(off.port, null);
  assert.equal(off.expiresText, '');
  assert.equal(off.address, '1.2.3.4');
  assert.equal(off.code, '');
});

test('buildView v2：表单绑定、二维码与指标绑定、已选/确认状态', () => {
  const offer = { code: '032570', payload: 'dshlink://p', expires_at: Date.now() + 60000 };
  const store = {
    snap: {
      running: true,
      port: 47820,
      ip: '192.168.1.5',
      fp: 'abcd1234',
      platform: 'android-proot',
      offer,
      external: true,
      trusted: [{ fp: 't1', name: '客厅平板', online: true, address: '192.168.1.8' }]
    },
    qr: { payload: offer.payload, dataUrl: 'data:image/png;base64,xx' },
    found: [{ fp: 'f1', name: '手机B', platform: 'android', address: '192.168.1.9', port: 47820 }],
    scanned: true,
    picked: { fp: 'f1', name: '手机B', address: '192.168.1.9', port: 47820 },
    confirm: { fp: 't1', name: '客厅平板' },
    error: null
  };
  const v = buildView(store, { locale: 'zh-CN', components: FULL_COMPONENTS });
  assert.equal(v.v, 2);
  assert.equal(v.type, 'stack');

  const forms = findTypes(v, ['form']);
  assert.equal(forms.length, 2);
  assert.equal(forms[0].submit, 'pair');
  assert.equal(forms[0].children[0].type, 'textField');
  assert.equal(forms[0].children[0].bind, 'data.form.code');
  assert.equal(forms[0].children[0].maxLength, 6);
  assert.equal(forms[1].submit, 'pairPayload');
  assert.equal(forms[1].children[0].bind, 'data.form.payload');
  assert.equal(forms[1].children[0].multiline, true);

  const imgs = findTypes(v, ['image']);
  assert.equal(imgs.length, 1);
  assert.deepEqual(imgs[0].src, { $: 'data.qr' });
  assert.deepEqual(imgs[0].caption, { $: 'data.address' });
  const metrics = findTypes(v, ['metric']);
  assert.deepEqual(metrics[0].value, { $: 'data.code' });

  // top actions：运行中不应出现 primary（v2 是 App 保留字段）
  const actions = findTypes(v, ['actions']);
  const top = actions[0].items;
  assert.deepEqual(top[0], { label: '关闭直连', action: 'toggle', icon: 'stop' });
  assert.ok(top.some((a) => a.action === 'toggle' && a.style === undefined));
  assert.ok(top.some((a) => a.action === 'refresh'));

  const lists = findTypes(v, ['list']);
  assert.equal(lists.length, 2);
  assert.equal(lists[0].items[0].trailing, '已选');
  assert.deepEqual(lists[0].items[0].action, { id: 'pick', args: { fp: 'f1' } });
  assert.equal(lists[1].items[0].trailing, '解绑');
  assert.deepEqual(lists[1].items[0].action, { id: 'askUnpair', args: { fp: 't1' } });

  const confirms = findTypes(v, ['confirm']);
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].id, 'unpair');
  assert.ok(JSON.stringify(v).includes('已开启 · 端口 47820'));
  assert.ok(JSON.stringify(v).includes('检测到命令行后台实例'));
});

test('buildView v1 降级：无表单与 v2 字段，保留 webHint 与 primary 开关', () => {
  const store = {
    snap: { running: false, port: 0, ip: '192.168.1.5', fp: 'abcd', platform: 'android-proot' },
    found: [],
    scanned: true,
    picked: null,
    confirm: null,
    error: null
  };
  const v1 = buildView(store, { locale: 'zh-CN', components: [] });
  assert.equal(v1.v, undefined);
  assert.equal(findTypes(v1, ['form']).length, 0);
  assert.equal(findTypes(v1, ['textField']).length, 0);
  const texts = findTypes(v1, ['text']).map((t) => t.text);
  assert.ok(texts.some((t) => String(t).includes('网页版设置页')));
  assert.ok(texts.some((t) => t === '附近没有发现开启直连的设备'));
  const top = findTypes(v1, ['actions'])[0].items;
  assert.equal(top[0].style, 'primary');
  assert.equal(top[0].action, 'toggle');

  const errView = buildView({ snap: null, snapError: new Error('boom') }, { locale: 'zh-CN' });
  const callout = findTypes(errView, ['callout'])[0];
  assert.equal(callout.tone, 'bad');
  assert.ok(callout.text.includes('读取直连状态失败'));
  assert.equal(findTypes(errView, ['actions'])[0].items[0].action, 'sync');

  const badSnap = buildView({ snap: { running: true, port: 1 }, error: new Error('oops') }, { locale: 'en', components: FULL_COMPONENTS });
  assert.ok(JSON.stringify(badSnap).includes('Cannot read link state: oops'));
});

test('应用动作：开关、刷新、换码、复制载荷', async () => {
  const panel = makePanel();
  const app = makeDshGoApp(panel, { log: () => {} });
  await app.viewFn({}, { locale: 'zh-CN', components: FULL_COMPONENTS });
  assert.equal(app._model().running, false);

  const on = await app.actions.toggle();
  assert.equal(on.refresh, PANEL_ID);
  assert.equal(on.toast, '直连已开启');
  assert.equal(on.patch.running, true);
  assert.equal(on.patch.port, 47820);
  assert.equal(on.patch.code, '123456');
  assert.match(on.patch.qr, /^data:image\/png;base64,/);
  assert.equal(panel.calls.start.length, 1);
  assert.equal(panel.calls.start[0].port, 47820);
  assert.equal(panel.calls.start[0].ip, '192.168.1.5');

  const copy = await app.actions.copyPayload();
  assert.equal(copy.copy, panel.snap.offer.payload);
  assert.equal(copy.toast, '已复制配对载荷');

  const st = await app.actions.sync();
  assert.equal(st.refresh, PANEL_ID);
  assert.equal(st.patch.running, true);

  panel.calls.refresh = 0;
  const rf = await app.actions.refresh();
  assert.equal(panel.calls.refresh, 1);
  assert.equal(rf.patch.running, true);

  const off = await app.actions.toggle();
  assert.equal(off.toast, '直连已关闭');
  assert.equal(off.patch.running, false);
  assert.equal(off.patch.qr, '');
  assert.equal(panel.calls.stop, 1);

  const copyOff = await app.actions.copyPayload();
  assert.equal(copyOff.toast, '还没有配对码，先开启直连');
  assert.equal(copyOff.copy, undefined);
});

test('应用动作：失败路径给出 toast 并保留快照', async () => {
  const panel = makePanel();
  panel.start = async () => {
    throw new Error('端口 47820 被占用');
  };
  const app = makeDshGoApp(panel);
  await app.viewFn({}, { locale: 'zh-CN' });
  const r = await app.actions.toggle();
  assert.equal(r.refresh, PANEL_ID);
  assert.match(r.toast, /^操作失败：端口 47820/);
  assert.equal(r.patch.running, false);
  assert.ok(r.toast.length <= 40);

  panel.refresh = async () => {
    throw new Error('refresh 失败');
  };
  const rf = await app.actions.refresh();
  assert.equal(rf.refresh, PANEL_ID);
  assert.equal(app._model().error.message, 'refresh 失败');
});

test('扫描、选设备、输码配对与多设备自动发现', async () => {
  const panel = makePanel();
  panel.peers = [
    { fp: 'f1', name: '手机B', platform: 'android', address: '192.168.1.9', port: 47820 },
    { fp: 'f2', name: '平板', platform: 'android', address: '192.168.1.10', port: 47820 }
  ];
  const app = makeDshGoApp(panel, {});
  await app.viewFn({}, { locale: 'zh-CN', components: FULL_COMPONENTS });

  assert.equal(app.actions.pair(null, { value: { values: { 'data.form.code': '12ab' } } }).toast, '配对码应为 6 位数字');
  assert.equal(app.actions.pair(null, {}).toast, '配对码应为 6 位数字');
  assert.equal(app.actions.pairPayload(null, { value: { values: { 'data.form.payload': '   ' } } }).toast, '载荷为空');

  const scan = app.actions.scan();
  assert.equal(scan.pending.label, '扫描中…');
  assert.ok(scan.pending.timeoutMs > 0);
  const scanRes = await scan.result();
  assert.equal(scanRes.toast, '发现 2 台设备');
  assert.equal(app.store.found.length, 2);
  assert.equal(app.store.scanned, true);
  assert.equal(panel.calls.discoverOpts.timeoutMs, 1500);

  const view = await app.viewFn({}, { locale: 'zh-CN', components: FULL_COMPONENTS });
  assert.equal(findTypes(view, ['list'])[0].items.length, 2);

  // 未选设备、发现多台 → 输码配对应报多台并自动拉列表
  panel.pair = async (o) => {
    panel.calls.pair.push(o);
    const e = new Error('发现 2 台设备，请先指定 host');
    e.code = 'E_USAGE';
    throw e;
  };
  const effMulti = app.actions.pair(null, { value: { values: { 'data.form.code': '123456' } } });
  assert.equal(effMulti.pending.label, '配对中…');
  const multiRes = await effMulti.result();
  assert.equal(multiRes.toast, '发现多台设备，请先在列表里选一台');
  assert.equal(app.store.found.length, 2);
  assert.equal(panel.calls.discover, 2);

  // 选中一台后再配
  const picked = await app.actions.pick(null, { value: { fp: 'f2' } });
  assert.equal(picked.toast, '已选 平板');
  assert.equal(app.store.picked.fp, 'f2');
  panel.pair = async (o) => {
    panel.calls.pair.push(o);
    return { peer: { name: '平板' } };
  };
  const effOk = app.actions.pair(null, { value: { values: { 'data.form.code': '654321' } } });
  const okRes = await effOk.result();
  assert.equal(okRes.toast, '已配对：平板');
  const last = panel.calls.pair.at(-1);
  assert.deepEqual(last, { host: '192.168.1.10', port: 47820, code: '654321' });
  assert.equal(app.store.picked, null);

  // 再点一次同一行取消选中
  await app.actions.pick(null, { value: { fp: 'f1' } });
  await app.actions.pick(null, { value: { fp: 'f1' } });
  assert.equal(app.store.picked, null);
  const nohit = await app.actions.pick(null, { value: { fp: 'nope' } });
  assert.equal(nohit.refresh, PANEL_ID);

  // 载荷配对
  panel.pair = async (o) => {
    panel.calls.pair.push(o);
    return { peer: { name: '载荷设备' } };
  };
  const effP = app.actions.pairPayload(null, { value: { values: { 'data.form.payload': ' dshlink://xyz ' } } });
  const pRes = await effP.result();
  assert.equal(pRes.toast, '已配对：载荷设备');
  assert.deepEqual(panel.calls.pair.at(-1), { payload: 'dshlink://xyz' });

  // 只有发现一台时可自动选目标
  app.store.found = [{ fp: 'only', name: '唯一', address: '192.168.1.20', port: 47820 }];
  app.store.picked = null;
  const effOne = app.actions.pair(null, { value: { values: { 'data.form.code': '111111' } } });
  await effOne.result();
  assert.deepEqual(panel.calls.pair.at(-1), { host: '192.168.1.20', port: 47820, code: '111111' });

  // 普通失败返回配对失败 toast
  panel.pair = async () => {
    const e = new Error('配对码不正确');
    e.code = 'E_PAIR_DENIED';
    throw e;
  };
  app.store.found = [];
  app.store.picked = null;
  const effBad = app.actions.pair(null, { value: { values: { 'data.form.code': '000000' } } });
  const badRes = await effBad.result();
  assert.equal(badRes.toast, '配对失败：配对码不正确');

  // 发现为空 / 扫描失败的短路径
  panel.discover = async () => {
    throw new Error('无响应');
  };
  const scanFail = await app.actions.scan().result();
  assert.equal(scanFail.toast, '扫描失败：无响应');
});

test('解绑：先确认再取消/确认', async () => {
  const panel = makePanel({
    trusted: [{ fp: 't1', name: '客厅平板', online: true, address: '192.168.1.8' }]
  });
  const app = makeDshGoApp(panel);
  await app.viewFn({}, { locale: 'zh-CN', components: FULL_COMPONENTS });

  const ask = await app.actions.askUnpair(null, { value: { fp: 't1' } });
  assert.equal(ask.refresh, PANEL_ID);
  assert.equal(app.store.confirm.fp, 't1');
  const v = await app.viewFn({}, { locale: 'zh-CN', components: FULL_COMPONENTS });
  assert.equal(findTypes(v, ['confirm']).length, 1);

  const nohit = await app.actions.askUnpair(null, { value: { fp: 'nope' } });
  assert.equal(nohit.refresh, PANEL_ID);
  assert.equal(app.store.confirm.fp, 't1');

  const cancel = await app.actions.unpair(null, { value: { confirmed: false } });
  assert.equal(cancel.refresh, PANEL_ID);
  assert.equal(app.store.confirm, null);
  assert.equal(panel.calls.unpair.length, 0);

  const stale = await app.actions.unpair(null, { value: { confirmed: true } });
  assert.equal(stale.refresh, PANEL_ID);
  assert.equal(panel.calls.unpair.length, 0);

  await app.actions.askUnpair(null, { value: { fp: 't1' } });
  const done = await app.actions.unpair(null, { value: { confirmed: true } });
  assert.equal(done.toast, '已解绑');
  assert.deepEqual(panel.calls.unpair, [{ peer: 't1' }]);
  assert.equal(app.store.confirm, null);
  assert.equal(done.patch.trustedCount, 0);
});

test('数据推送与状态条：定时 emit、停止后不再推送', async () => {
  const panel = makePanel();
  const app = makeDshGoApp(panel);
  const seen = [];
  const stop = app.dataFn({}, (d) => seen.push(d), { locale: 'zh-CN' });
  await sleep(40);
  assert.ok(seen.length >= 1);
  assert.equal(seen[0].running, false);
  assert.equal(seen[0].fp, 'abcd1234');

  await app.actions.toggle();
  await sleep(40);
  stop();

  const strip = [];
  const stopStrip = app.stripFn({}, (s) => strip.push(s), { locale: 'zh-CN' });
  await sleep(40);
  assert.ok(strip.length >= 1);
  assert.equal(strip[0].icon, 'link');
  assert.equal(strip[0].tone, 'good');
  assert.ok(strip[0].text.includes('直连已开启 123456'));
  assert.ok(strip[0].text.length <= 60);
  stopStrip();

  // 关闭直连后状态条转为未开启文案与 muted
  await app.actions.toggle();
  const strip2 = [];
  const stopStrip2 = app.stripFn({}, (s) => strip2.push(s), { locale: 'en' });
  await sleep(40);
  assert.equal(strip2[0].tone, 'muted');
  assert.equal(strip2[0].text, 'Device link off · tap to start');
  stopStrip2();
});

test('状态条文案：无配对码时只显示端口', () => {
  const panel = makePanel({ running: true, port: 47820, offer: { code: '', payload: '', expires_at: Date.now() } });
  const app = makeDshGoApp(panel);
  app.store.snap = panel.snap;
  assert.equal(app._stripText('zh-CN'), '直连已开启 · 端口 47820');
});

test('installDshGo：只在 ctx.inject([dshGo]) 里注册面板与状态条，并随 effect 释放', async () => {
  assert.equal(hostInject.includes('dshGo'), false, '顶层 inject 不能包含 dshGo');

  const panel = makePanel();
  const reg = { panels: {}, strips: {}, refreshed: [] };
  const fakeDshGo = {
    panel(id, def) {
      reg.panels[id] = def;
      return () => {
        reg.panelDisposed = true;
      };
    },
    strip(id, fn) {
      reg.strips[id] = fn;
      return () => {
        reg.stripDisposed = true;
      };
    },
    refresh(id) {
      reg.refreshed.push(id);
    }
  };
  const effects = [];
  const injected = [];
  const ctx = {
    inject(deps, cb) {
      injected.push(deps);
      cb({
        dshGo: fakeDshGo,
        effect(fn, label) {
          effects.push({ fn, label });
        }
      });
    }
  };
  const logs = [];
  assert.equal(installDshGo(ctx, panel, { log: (m) => logs.push(m) }), true);
  assert.deepEqual(injected, [['dshGo']]);
  assert.deepEqual(Object.keys(reg.panels), [PANEL_ID]);
  assert.deepEqual(Object.keys(reg.strips), [STRIP_ID]);
  assert.equal(typeof reg.panels[PANEL_ID].view, 'function');
  assert.equal(typeof reg.panels[PANEL_ID].data, 'function');
  assert.equal(typeof reg.strips[STRIP_ID], 'function');
  assert.equal(effects.length, 1);
  assert.equal(typeof effects[0].fn(), 'function');
  const dispose = effects[0].fn();
  dispose();
  assert.equal(reg.panelDisposed, true);
  assert.equal(reg.stripDisposed, true);
  assert.ok(logs.some((l) => l.includes('DSH Go 原生界面已注册')));

  // 视图与动作真正通过桥跑一遍
  const view = await reg.panels[PANEL_ID].view({}, { locale: 'zh-CN', components: FULL_COMPONENTS });
  assert.equal(view.type, 'stack');
  const eff = await reg.panels[PANEL_ID].actions.toggle();
  assert.equal(eff.refresh, PANEL_ID);
  assert.equal(panel.calls.start.length, 1);
  assert.equal(reg.refreshed.includes(PANEL_ID), true);

  // 没有 ctx.inject 的环境安全跳过
  assert.equal(installDshGo({}, panel), false);
  assert.equal(installDshGo(null, panel), false);

  // dshGo 服务缺 panel() 时只记日志不抛错
  const badCtx = {
    inject(deps, cb) {
      cb({ dshGo: {}, effect() {} });
    }
  };
  const badLogs = [];
  assert.equal(installDshGo(badCtx, panel, { log: (m) => badLogs.push(m) }), true);
  assert.ok(badLogs.some((l) => l.includes('缺少 panel()')));

  // dshGo.panel 抛错不会影响宿主插件启动
  const throwCtx = {
    inject(deps, cb) {
      cb({
        dshGo: {
          panel() {
            throw new Error('boom');
          }
        }
      });
    }
  };
  const throwLogs = [];
  assert.equal(installDshGo(throwCtx, panel, { log: (m) => throwLogs.push(m) }), true);
  assert.ok(throwLogs.some((l) => l.includes('注册失败')));
});
