/**
 * dsh-link — DSH Go 手机端宿主半侧（原生界面）。
 *
 * DSH Go 的 App 界面是原生 Flutter，看不到 DSH Web 的设置页；原生入口由
 * package.json 的 `dshGo` 清单声明，内容由这里的 `ctx.dshGo` 提供：
 *   - 面板 `link`（全部功能 / 插件详情）：开关、二维码、6 位码、扫描附近、输码/载荷配对、解绑；
 *   - 状态条 `link-strip`（输入框上方一行）：直连状态 + 配对码，点按打开面板。
 * 只有装了 dsh-go-bridge 的主机才会进 `ctx.inject(['dshGo'], ...)`；网页版 DSH 完全不受影响。
 *
 * 视图按 App 能力降级：caps.components 有 v2 组件时用 `v: 2`（带表单输入），
 * 否则退回 v1 视图（只能开关 / 看码 / 看列表，输入配对码引导到网页版设置页）。
 */
import { qrPngDataUrl } from '../src/qr.js';
import { bestLanIp } from '../src/net.js';

export const PANEL_ID = 'link';
export const STRIP_ID = 'link-strip';

const STR = {
  zh: {
    stripOn: (code, port) => (code ? `直连已开启 ${code} · 端口 ${port}` : `直连已开启 · 端口 ${port}`),
    stripOff: '设备直连未开启 · 点此开启',
    statusOn: (port) => `已开启 · 端口 ${port}`,
    statusOff: '直连未开启',
    statusError: (msg) => `读取直连状态失败：${msg}`,
    external: '检测到命令行后台实例，请先在终端执行 dsh-link down',
    fp: (fp, platform) => `身份指纹 ${fp}${platform ? ` · ${platform}` : ''}`,
    start: '开启直连',
    stop: '关闭直连',
    newCode: '换一个码',
    sync: '刷新',
    copyPayload: '复制载荷',
    copyPayloadDone: '已复制配对载荷',
    copyPayloadFail: '还没有配对码，先开启直连',
    started: '直连已开启',
    stopped: '直连已关闭',
    scan: '扫描附近',
    scanning: '扫描中…',
    scanEmpty: '附近没有发现开启直连的设备',
    scanFound: (n) => `发现 ${n} 台设备`,
    pairCodeLabel: '6 位配对码',
    pairCodeHint: '对方屏幕上的 6 位数字',
    pairSubmit: '输码配对',
    pairPayloadLabel: '配对载荷',
    pairPayloadHint: 'dshlink://…',
    pairPayloadSubmit: '用载荷配对',
    pairing: '配对中…',
    paired: (name) => `已配对：${name}`,
    pairFail: (msg) => `配对失败：${msg}`,
    pairNeedCode: '请先输入 6 位配对码',
    pairMulti: '发现多台设备，请先在列表里选一台',
    pickHint: (name) => `已选设备：${name}`,
    pickDone: (name) => `已选 ${name}`,
    trusted: '已配对设备',
    noTrusted: '还没有已配对设备',
    online: '在线',
    offline: '离线',
    unpair: '解绑',
    unpairAsk: (name) => `解绑后双方都会删除信任：${name}？`,
    unpairConfirm: '确认解绑',
    cancel: '取消',
    unpairDone: '已解绑',
    webHint: '输入配对码或载荷请用网页版设置页（设置 › 设备直连）',
    qrAlt: '配对二维码',
    qrCodeMetric: '6 位配对码',
    expires: (t) => `有效期剩余 ${t}`,
    footer: '关闭页面不会断开直连；流量只在本机与内网设备之间。',
    wrongCode: '配对码应为 6 位数字',
    scanFail: (msg) => `扫描失败：${msg}`,
    toggleFail: (msg) => `操作失败：${msg}`,
    selected: '已选',
    emptyPayload: '载荷为空'
  },
  en: {
    stripOn: (code, port) => (code ? `Link on · ${code} · :${port}` : `Link on · :${port}`),
    stripOff: 'Device link off · tap to start',
    statusOn: (port) => `On · port ${port}`,
    statusOff: 'Device link off',
    statusError: (msg) => `Cannot read link state: ${msg}`,
    external: 'A CLI daemon is running; run dsh-link down first',
    fp: (fp, platform) => `Identity ${fp}${platform ? ` · ${platform}` : ''}`,
    start: 'Start device link',
    stop: 'Stop device link',
    newCode: 'New code',
    sync: 'Refresh',
    copyPayload: 'Copy payload',
    copyPayloadDone: 'Pairing payload copied',
    copyPayloadFail: 'Turn the link on first',
    started: 'Device link started',
    stopped: 'Device link stopped',
    scan: 'Scan LAN',
    scanning: 'Scanning…',
    scanEmpty: 'No device with link on nearby',
    scanFound: (n) => `Found ${n} device(s)`,
    pairCodeLabel: '6-digit code',
    pairCodeHint: '6 digits shown on the other device',
    pairSubmit: 'Pair with code',
    pairPayloadLabel: 'Pairing payload',
    pairPayloadHint: 'dshlink://…',
    pairPayloadSubmit: 'Pair with payload',
    pairing: 'Pairing…',
    paired: (name) => `Paired: ${name}`,
    pairFail: (msg) => `Pair failed: ${msg}`,
    pairNeedCode: 'Enter the 6-digit code first',
    pairMulti: 'Several devices found; pick one in the list first',
    pickHint: (name) => `Selected: ${name}`,
    pickDone: (name) => `Selected ${name}`,
    trusted: 'Paired devices',
    noTrusted: 'No paired devices yet',
    online: 'online',
    offline: 'offline',
    unpair: 'Unpair',
    unpairAsk: (name) => `Unpairing removes trust on both sides: ${name}?`,
    unpairConfirm: 'Unpair',
    cancel: 'Cancel',
    unpairDone: 'Unpaired',
    webHint: 'Enter codes or payloads in the web settings page (Settings › Device Link)',
    qrAlt: 'Pairing QR code',
    qrCodeMetric: '6-digit code',
    expires: (t) => `Expires in ${t}`,
    footer: 'Closing this page keeps the link; traffic stays between this device and LAN peers.',
    wrongCode: 'The code must be 6 digits',
    scanFail: (msg) => `Scan failed: ${msg}`,
    toggleFail: (msg) => `Failed: ${msg}`,
    selected: 'selected',
    emptyPayload: 'Payload is empty'
  }
};

export function langOf(locale) {
  return String(locale || 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function trim(s, n) {
  const arr = Array.from(String(s ?? ''));
  return arr.length <= n ? arr.join('') : arr.slice(0, n - 1).join('') + '…';
}

function errText(e) {
  return String(e && e.message ? e.message : e || 'unknown');
}

function componentsOf(caps) {
  const list = caps && Array.isArray(caps.components) ? caps.components : null;
  return list || [];
}

/** caps.components 有这些 v2 组件才用表单；没给 components（旧 App）按 v1 处理 */
export function supportsForms(caps) {
  const list = componentsOf(caps);
  if (!list.length) return false;
  return ['form', 'textField', 'stack', 'callout', 'list', 'image', 'metric', 'actions', 'confirm'].every((n) => list.includes(n));
}

/** 把 panel.state() 收成原生模型（JSON 安全）；store 里是上一次的快照与本地交互状态 */
export function modelOf(store, locale) {
  const s = store.snap || {};
  const offer = s.offer || null;
  const run = !!s.running;
  const lang = langOf(locale);
  const tr = STR[lang];
  const left = offer ? Math.max(0, Math.round((offer.expires_at - Date.now()) / 1000)) : 0;
  const mm = Math.floor(left / 60);
  const ss = String(left % 60).padStart(2, '0');
  const expires = offer ? `${mm}:${ss}` : '';
  const ip = s.ip || '';
  return {
    running: run,
    port: run ? s.port ?? null : null,
    fp: s.fp || '',
    platform: s.platform || '',
    code: offer && offer.code ? offer.code : '',
    expires,
    expiresText: offer ? tr.expires(expires) : '',
    payload: offer && offer.payload ? offer.payload : '',
    address: offer ? `${ip}:${s.port ?? ''}` : ip,
    qr: store.qr && offer && store.qr.payload === offer.payload ? store.qr.dataUrl : '',
    trustedCount: Array.isArray(s.trusted) ? s.trusted.length : 0,
    onlineCount: s.online_count || 0,
    error: store.error || ''
  };
}

/** 原生面板视图（纯函数，便于单测）：结构按 store 里的快照与交互状态生成 */
export function buildView(store, caps = {}) {
  const lang = langOf(caps.locale);
  const tr = STR[lang];
  const s = store.snap || {};
  const run = !!s.running;
  const trusted = Array.isArray(s.trusted) ? s.trusted : [];
  const found = Array.isArray(store.found) ? store.found : [];
  const picked = store.picked || null;
  const confirm = store.confirm || null;
  const v2 = supportsForms(caps);
  const ch = [];

  if (store.snapError && !store.snap) {
    ch.push({ type: 'callout', text: trim(tr.statusError(trim(errText(store.snapError), 60)), 120), tone: 'bad' });
    ch.push({ type: 'actions', items: [{ label: tr.sync, action: 'sync', icon: 'retry' }] });
    return { ...(v2 ? { v: 2 } : {}), type: 'stack', children: ch };
  }

  ch.push({ type: 'callout', text: run ? tr.statusOn(s.port) : tr.statusOff, tone: run ? 'good' : 'info' });
  if (s.external) ch.push({ type: 'callout', text: tr.external, tone: 'warn' });
  if (store.error) ch.push({ type: 'callout', text: trim(tr.statusError(trim(errText(store.error), 60)), 120), tone: 'warn' });
  if (s.fp) ch.push({ type: 'text', text: tr.fp(s.fp, s.platform || ''), tone: 'muted' });

  const topActions = [];
  topActions.push(
    run
      ? { label: tr.stop, action: 'toggle', icon: 'stop' }
      : { label: tr.start, action: 'toggle', icon: 'play', ...(v2 ? {} : { style: 'primary' }) }
  );
  if (run) topActions.push({ label: tr.newCode, action: 'refresh', icon: 'refresh' });
  topActions.push({ label: tr.sync, action: 'sync', icon: 'retry' });
  ch.push({ type: 'actions', items: topActions });

  if (run) {
    ch.push({
      type: 'image',
      src: { $: 'data.qr' },
      alt: tr.qrAlt,
      aspect: 1,
      caption: { $: 'data.address' }
    });
    ch.push({ type: 'metric', label: tr.qrCodeMetric, value: { $: 'data.code' } });
    ch.push({ type: 'text', text: { $: 'data.expiresText' }, tone: 'muted' });
    ch.push({
      type: 'actions',
      items: [{ label: tr.copyPayload, action: 'copyPayload', icon: 'copy' }]
    });
  }

  if (picked) {
    ch.push({ type: 'text', text: tr.pickHint(`${picked.name}（${picked.address}:${picked.port}）`), tone: 'muted' });
  }

  if (v2) {
    ch.push({
      type: 'form',
      submit: 'pair',
      submitLabel: tr.pairSubmit,
      children: [
        {
          type: 'textField',
          label: tr.pairCodeLabel,
          bind: 'data.form.code',
          placeholder: tr.pairCodeHint,
          maxLength: 6,
          pattern: 'integer'
        }
      ]
    });
  }

  ch.push({ type: 'actions', items: [{ label: tr.scan, action: 'scan', icon: 'search' }] });
  if (found.length) {
    ch.push({
      type: 'list',
      items: found.slice(0, 20).map((p) => {
        const row = {
          title: p.name || p.fp || 'unknown',
          subtitle: `${p.platform || 'unknown'} · ${p.address}:${p.port}`,
          action: { id: 'pick', args: { fp: p.fp } }
        };
        if (picked && picked.fp === p.fp) row.trailing = tr.selected;
        return row;
      })
    });
  } else if (store.scanned) {
    ch.push({ type: 'text', text: tr.scanEmpty, tone: 'muted' });
  }

  if (v2) {
    ch.push({
      type: 'form',
      submit: 'pairPayload',
      submitLabel: tr.pairPayloadSubmit,
      children: [
        {
          type: 'textField',
          label: tr.pairPayloadLabel,
          bind: 'data.form.payload',
          placeholder: tr.pairPayloadHint,
          multiline: true,
          maxLines: 2,
          maxLength: 600
        }
      ]
    });
  } else {
    ch.push({ type: 'text', text: tr.webHint, tone: 'muted' });
  }

  ch.push({ type: 'text', text: tr.trusted });
  if (trusted.length) {
    ch.push({
      type: 'list',
      items: trusted.slice(0, 20).map((t) => ({
        title: `${t.name || 'unknown'} · ${t.online ? tr.online : tr.offline}`,
        subtitle: `${t.fp}${t.address ? ` · ${t.address}` : ''}`,
        tone: t.online ? 'good' : 'muted',
        trailing: tr.unpair,
        action: { id: 'askUnpair', args: { fp: t.fp } }
      }))
    });
  } else {
    ch.push({ type: 'text', text: tr.noTrusted, tone: 'muted' });
  }

  if (confirm) {
    ch.push({ type: 'callout', text: trim(tr.unpairAsk(confirm.name), 120), tone: 'warn' });
    ch.push({ type: 'confirm', id: 'unpair', confirmLabel: tr.unpairConfirm, cancelLabel: tr.cancel });
  }

  ch.push({ type: 'text', text: tr.footer, tone: 'muted' });

  return { ...(v2 ? { v: 2 } : {}), type: 'stack', children: ch };
}

/**
 * 原生宿主控制器：持有面板状态机与动作处理器，`install(dshGo)` 注册到桥。
 * 拆出来是为了单测可以直接调 actions，不依赖真实 DSH Go App。
 */
export function makeDshGoApp(panel, opts = {}) {
  const log = opts.log || (() => {});
  const refreshFn = opts.refresh || (() => {});
  const store = {
    snap: null,
    snapError: null,
    error: null,
    found: [],
    scanned: false,
    picked: null,
    confirm: null,
    form: { code: '', payload: '' },
    qr: null,
    qrLoading: null
  };
  async function loadSnap() {
    try {
      store.snap = await panel.state();
      store.snapError = null;
    } catch (e) {
      if (!store.snap) store.snapError = e;
      store.error = e;
    }
    return store.snap;
  }

  async function ensureQr() {
    const offer = store.snap && store.snap.offer;
    if (!offer || !offer.payload) return;
    if (store.qr && store.qr.payload === offer.payload) return;
    if (store.qrLoading && store.qrLoading.payload === offer.payload) {
      try {
        await store.qrLoading.promise;
      } catch {}
      return;
    }
    const entry = { payload: offer.payload, promise: null };
    entry.promise = qrPngDataUrl(offer.payload).then(
      (dataUrl) => {
        store.qr = { payload: offer.payload, dataUrl };
      },
      (e) => {
        log(`二维码 PNG 生成失败：${errText(e)}`);
      }
    );
    store.qrLoading = entry;
    try {
      await entry.promise;
    } finally {
      if (store.qrLoading === entry) store.qrLoading = null;
    }
  }

  async function sync() {
    await loadSnap();
    await ensureQr();
    refreshFn(PANEL_ID);
  }

  function pickTarget() {
    if (store.picked) {
      const p = store.picked;
      return { host: p.address, port: p.port, name: p.name };
    }
    if (store.found.length === 1) {
      const p = store.found[0];
      return { host: p.address, port: p.port, name: p.name };
    }
    return null;
  }

  function toastText(fn, arg) {
    return trim(fn(arg), 40);
  }

  async function doPair({ code, payload }) {
    const lang = langOf(store.locale);
    const tr = STR[lang];
    try {
      if (payload) {
        const res = await panel.pair({ payload });
        const name = res?.peer?.name || 'device';
        store.error = null;
        store.form.payload = '';
        await loadSnap();
        return { ok: true, name, text: toastText(tr.paired, name) };
      }
      const target = pickTarget();
      if (target) {
        const res = await panel.pair({ host: target.host, port: target.port, code });
        const name = res?.peer?.name || target.name || 'device';
        store.error = null;
        store.picked = null;
        store.form.code = '';
        await loadSnap();
        return { ok: true, name, text: toastText(tr.paired, name) };
      }
      const res = await panel.pair({ code });
      const name = res?.peer?.name || 'device';
      store.error = null;
      store.form.code = '';
      await loadSnap();
      return { ok: true, name, text: toastText(tr.paired, name) };
    } catch (e) {
      const msg = errText(e);
      store.error = null;
      if (e && e.code === 'E_USAGE' && /发现 \d+ 台|台设备/.test(msg)) {
        // 多台设备：把发现的列表拉出来让用户选
        try {
          const found = await panel.discover({ timeoutMs: 1200 });
          store.found = found?.peers || [];
          store.scanned = true;
          await loadSnap();
        } catch {}
        return { ok: false, error: e, text: toastText(() => tr.pairMulti, null) };
      }
      if (e && e.code === 'E_DISCOVERY_EMPTY') {
        return { ok: false, error: e, text: trim(tr.pairFail(trim(msg, 28)), 40) };
      }
      return { ok: false, error: e, text: trim(tr.pairFail(trim(msg, 28)), 40) };
    }
  }

  const actions = {
    async toggle() {
      const lang = langOf(store.locale);
      const tr = STR[lang];
      const running = !!(store.snap && store.snap.running);
      try {
        if (running) {
          await panel.stop();
          store.error = null;
          await sync();
          return { refresh: PANEL_ID, patch: modelOf(store, store.locale), toast: tr.stopped };
        }
        await panel.start({ port: 47820, ip: store.snap?.ip || bestLanIp() });
        store.error = null;
        await sync();
        return { refresh: PANEL_ID, patch: modelOf(store, store.locale), toast: tr.started };
      } catch (e) {
        store.error = e;
        await sync();
        return { refresh: PANEL_ID, patch: modelOf(store, store.locale), toast: trim(tr.toggleFail(trim(errText(e), 24)), 40) };
      }
    },

    async refresh() {
      try {
        await panel.refresh();
        store.error = null;
      } catch (e) {
        store.error = e;
      }
      await sync();
      return { refresh: PANEL_ID, patch: modelOf(store, store.locale) };
    },

    async sync() {
      await sync();
      return { refresh: PANEL_ID, patch: modelOf(store, store.locale) };
    },

    async copyPayload() {
      const lang = langOf(store.locale);
      const tr = STR[lang];
      await loadSnap();
      const payload = store.snap?.offer?.payload;
      if (!payload) return { toast: tr.copyPayloadFail };
      return { copy: payload, toast: tr.copyPayloadDone };
    },

    scan() {
      const lang = langOf(store.locale);
      const tr = STR[lang];
      return {
        pending: { label: tr.scanning, timeoutMs: 15000 },
        result: async (signal) => {
          try {
            const found = await panel.discover({ timeoutMs: 1500 });
            if (signal?.aborted) return { toast: tr.scanEmpty };
            store.found = found?.peers || [];
            store.scanned = true;
            store.picked = null;
            await loadSnap();
            refreshFn(PANEL_ID);
            const text = store.found.length ? tr.scanFound(store.found.length) : tr.scanEmpty;
            return { patch: modelOf(store, store.locale), toast: trim(text, 40) };
          } catch (e) {
            return { toast: trim(tr.scanFail(trim(errText(e), 20)), 40) };
          }
        }
      };
    },

    async pick(_scope, event) {
      const lang = langOf(store.locale);
      const tr = STR[lang];
      const fp = event?.value?.fp;
      const p = (store.found || []).find((x) => x.fp === fp);
      if (!p) return { refresh: PANEL_ID };
      store.picked = store.picked && store.picked.fp === p.fp ? null : { fp: p.fp, name: p.name, address: p.address, port: p.port };
      refreshFn(PANEL_ID);
      return {
        refresh: PANEL_ID,
        patch: modelOf(store, store.locale),
        ...(store.picked ? { toast: trim(tr.pickDone(store.picked.name), 40) } : {})
      };
    },

    pair(_scope, event) {
      const lang = langOf(store.locale);
      const tr = STR[lang];
      const raw = event?.value?.values?.['data.form.code'];
      const code = String(raw ?? '').trim();
      if (!/^\d{6}$/.test(code)) return { toast: tr.wrongCode };
      return {
        pending: { label: tr.pairing, timeoutMs: 30000 },
        result: async () => {
          const r = await doPair({ code });
          refreshFn(PANEL_ID);
          return { patch: modelOf(store, lang), toast: r.text };
        }
      };
    },

    pairPayload(_scope, event) {
      const lang = langOf(store.locale);
      const tr = STR[lang];
      const payload = String(event?.value?.values?.['data.form.payload'] ?? '').trim();
      if (!payload) return { toast: tr.emptyPayload };
      return {
        pending: { label: tr.pairing, timeoutMs: 30000 },
        result: async () => {
          const r = await doPair({ payload });
          refreshFn(PANEL_ID);
          return { patch: modelOf(store, lang), toast: r.text };
        }
      };
    },

    async askUnpair(_scope, event) {
      const fp = event?.value?.fp;
      const t = (store.snap?.trusted || []).find((x) => x.fp === fp);
      if (!t) return { refresh: PANEL_ID };
      store.confirm = { fp: t.fp, name: t.name || t.fp };
      refreshFn(PANEL_ID);
      return { refresh: PANEL_ID, patch: modelOf(store, store.locale) };
    },

    async unpair(_scope, event) {
      const lang = langOf(store.locale);
      const tr = STR[lang];
      if (!store.confirm) return { refresh: PANEL_ID };
      if (!event?.value?.confirmed) {
        store.confirm = null;
        refreshFn(PANEL_ID);
        return { refresh: PANEL_ID, patch: modelOf(store, store.locale) };
      }
      const target = store.confirm;
      try {
        await panel.unpair({ peer: target.fp });
        store.error = null;
      } catch (e) {
        store.error = e;
      }
      store.confirm = null;
      await sync();
      return { refresh: PANEL_ID, patch: modelOf(store, store.locale), toast: tr.unpairDone };
    }
  };

  function viewFn(scope, caps) {
    store.locale = caps?.locale || 'en';
    return loadSnap().then(async () => {
      await ensureQr();
      return buildView(store, { ...(caps || {}), locale: store.locale });
    });
  }

  function dataFn(scope, emit, caps) {
    store.locale = caps?.locale || store.locale || 'en';
    let stopped = false;
    let ticking = false;
    const tick = async () => {
      if (stopped || ticking) return;
      ticking = true;
      try {
        await loadSnap();
        await ensureQr();
        if (!stopped) emit(modelOf(store, store.locale));
      } catch (e) {
        log(`原生面板数据推送失败：${errText(e)}`);
      } finally {
        ticking = false;
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  function stripTextFor(locale) {
    const tr = STR[langOf(locale)];
    const s = store.snap || {};
    if (s.running) return tr.stripOn(s.offer?.code || '', s.port ?? '');
    return tr.stripOff;
  }

  function stripFn(scope, emit, caps) {
    store.locale = caps?.locale || store.locale || 'en';
    let stopped = false;
    let timer = null;
    const tick = async () => {
      if (stopped) return;
      try {
        await loadSnap();
        await ensureQr();
        if (!stopped) {
          const s = store.snap || {};
          emit({ text: trim(stripTextFor(store.locale), 60), icon: 'link', tone: s.running ? 'good' : 'muted' });
        }
      } catch (e) {
        log(`状态条推送失败：${errText(e)}`);
      }
    };
    tick();
    timer = setInterval(tick, 2000);
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    };
  }

  function install(dshGo) {
    const disposers = [];
    if (typeof dshGo.panel === 'function') {
      const d = dshGo.panel(PANEL_ID, { view: viewFn, data: dataFn, actions });
      if (typeof d === 'function') disposers.push(d);
    }
    if (typeof dshGo.strip === 'function') {
      const d = dshGo.strip(STRIP_ID, stripFn);
      if (typeof d === 'function') disposers.push(d);
    }
    return () => {
      for (const d of disposers.splice(0)) {
        try {
          d();
        } catch {}
      }
    };
  }

  return { store, actions, viewFn, dataFn, stripFn, install, _sync: sync, _loadSnap: loadSnap, _stripText: stripTextFor, _model: () => modelOf(store, store.locale) };
}

/**
 * 在宿主插件里接入 DSH Go 原生半侧。
 * 必须用 `ctx.inject(['dshGo'], ...)`，且不能把 dshGo 写进顶层 inject——否则没有桥接的
 * 桌面 DSH 上整个插件起不来。
 */
export function installDshGo(ctx, panel, { log = () => {} } = {}) {
  if (!ctx || typeof ctx.inject !== 'function') {
    log('ctx.inject 不可用，跳过 DSH Go 原生界面');
    return false;
  }
  try {
    ctx.inject(['dshGo'], (c) => {
      const dshGo = c && c.dshGo;
      if (!dshGo || typeof dshGo.panel !== 'function') {
        log('dshGo 服务缺少 panel()，跳过原生界面');
        return;
      }
      const app = makeDshGoApp(panel, {
        log,
        refresh: (id) => {
          try {
            if (typeof dshGo.refresh === 'function') dshGo.refresh(id);
          } catch {}
        }
      });
      const dispose = app.install(dshGo);
      if (typeof c.effect === 'function') {
        c.effect(() => dispose, 'dsh-link dshGo');
      }
      log(`DSH Go 原生界面已注册（panel=${PANEL_ID} strip=${STRIP_ID}）`);
    });
  } catch (e) {
    log(`DSH Go 原生界面注册失败：${errText(e)}`);
  }
  return true;
}
