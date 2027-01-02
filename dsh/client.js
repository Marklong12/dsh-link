/*!
 * dsh-link — DSH Web 客户端半侧（设置 › 设备直连）
 *
 * 手写 artifact：不依赖构建工具、不用 JSX，只用 React.createElement。
 * 模块 id 必须等于 package.json 的 name；factory 是 DSH 浏览器模块加载器的 lazy-CJS 契约。
 * 所有宿主交互都走同源 /dsh-link/api/*（带 x-dsh-link 请求头）。
 */
(function () {
  'use strict';

  window.__ModuleLoader__.load({
    id: 'dsh-link',
    factory: function (require) {
      var module = { exports: {} };
      var exports = module.exports;

      var React = require('react');
      var h = React.createElement;

      var NS = 'dsh-link';
      var ROUTE = '/dsh-link/api';
      var GUARD = 'x-dsh-link';

      var zh = {
        nav: '设备直连',
        title: '设备直连（dsh-link）',
        loading: '正在读取直连状态…',
        loadFail: '读取直连状态失败',
        retry: '重试',
        on: '已开启',
        off: '未开启',
        heroOn: '本机已可被局域网设备连接，端口',
        heroOff: '开启后本机生成二维码与 6 位码，手机用 DSH Go 扫码或附近设备自动发现即可配对，一次配对以后免码直连。',
        external: '检测到命令行后台实例（pid / 端口），请先在终端执行 dsh-link down，再在页面开启。',
        fp: '身份指纹',
        startBtn: '一键开启直连',
        stopBtn: '关闭直连',
        starting: '开启中…',
        stopping: '关闭中…',
        started: '直连已开启',
        stopped: '直连已关闭',
        qrTitle: '扫码或输码配对',
        codeLabel: '6 位配对码',
        expires: '有效期剩余',
        expired: '已过期，正在换新码…',
        address: '扫码地址',
        ipPick: '本机网卡',
        refreshCode: '换一个码',
        copyPayload: '复制载荷',
        copied: '载荷已复制',
        copyFail: '复制失败，请手动选择载荷文本',
        refreshed: '已换新码',
        qrHint: '手机用 DSH Go 扫码，或在另一台设备的「附近设备」里输入这 6 位码。码一次性，用掉或过期会自动换新。',
        nearTitle: '附近设备',
        scanBtn: '扫描附近',
        scanning: '扫描中…',
        scanHint: '点击「扫描附近」，查找同一局域网里开启直连的设备，然后输入它屏幕上的 6 位码配对。',
        scanNone: '附近没发现设备（确认对方已开启直连，且在同一 Wi-Fi / 网段）。',
        pairBtn: '配对',
        pairing: '配对中…',
        cancel: '取消',
        codePh: '6 位码',
        pairOk: '配对成功',
        payloadPh: '或粘贴 dshlink://... 配对载荷（扫码得到）',
        pairPayload: '用载荷配对',
        peersTitle: '已配对设备',
        peersNone: '还没有配对设备。开启本机直连让对方来配，或用上面的「附近设备」去配。',
        online: '在线',
        offline: '离线',
        unpairBtn: '解绑',
        unpairConfirm: '确认解绑',
        foot: '本页只在本机 DSH 与内网设备之间通信；关闭页面不会关闭直连，可在上方按钮随时开关。',
      };

      var en = {
        nav: 'Device Link',
        title: 'Device Link (dsh-link)',
        loading: 'Loading link status…',
        loadFail: 'Failed to load link status',
        retry: 'Retry',
        on: 'On',
        off: 'Off',
        heroOn: 'This device is reachable on the LAN, port',
        heroOff: 'Turn it on to show a QR code and a 6-digit code. Scan with DSH Go or discover on LAN to pair once; afterwards both sides reconnect without codes.',
        external: 'A CLI background daemon is running (pid / port). Run dsh-link down in a terminal before starting from this page.',
        fp: 'Identity fingerprint',
        startBtn: 'Start device link',
        stopBtn: 'Stop device link',
        starting: 'Starting…',
        stopping: 'Stopping…',
        started: 'Device link started',
        stopped: 'Device link stopped',
        qrTitle: 'Pair by QR or code',
        codeLabel: '6-digit code',
        expires: 'Expires in',
        expired: 'Expired, rotating…',
        address: 'Address',
        ipPick: 'Interface',
        refreshCode: 'New code',
        copyPayload: 'Copy payload',
        copied: 'Payload copied',
        copyFail: 'Copy failed; select the payload manually',
        refreshed: 'New code generated',
        qrHint: 'Scan with DSH Go, or enter this 6-digit code under Nearby devices on the other side. Single-use; rotates when used or expired.',
        nearTitle: 'Nearby devices',
        scanBtn: 'Scan LAN',
        scanning: 'Scanning…',
        scanHint: 'Scan the LAN for devices with link enabled, then enter the 6-digit code shown on that device.',
        scanNone: 'No devices found (make sure the peer has link enabled and is on the same Wi-Fi / subnet).',
        pairBtn: 'Pair',
        pairing: 'Pairing…',
        cancel: 'Cancel',
        codePh: '6 digits',
        pairOk: 'Paired',
        payloadPh: 'Or paste dshlink://... pairing payload (from QR)',
        pairPayload: 'Pair with payload',
        peersTitle: 'Paired devices',
        peersNone: 'No paired devices yet. Start link on this device for others to pair, or use Nearby devices above.',
        online: 'online',
        offline: 'offline',
        unpairBtn: 'Unpair',
        unpairConfirm: 'Confirm unpair',
        foot: 'Traffic stays between this DSH host and LAN peers. Closing this page does not stop the link; use the button above.',
      };

      // ─── 样式 ────────────────────────────────────────────────────────────────
      function ensureCss() {
        if (typeof document === 'undefined' || document.getElementById('dshlink-style')) return;
        var style = document.createElement('style');
        style.id = 'dshlink-style';
        style.textContent = [
          '.dshlink-root{display:flex;flex-direction:column;gap:14px;padding:4px 0 24px;color:inherit;font-size:13px;line-height:1.5}',
          '.dshlink-card{border:1px solid rgba(128,128,128,.24);border-radius:12px;padding:16px;background:rgba(128,128,128,.05)}',
          '.dshlink-hero{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}',
          '.dshlink-titleRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
          '.dshlink-title{margin:0;font-size:16px;font-weight:600}',
          '.dshlink-pill{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid rgba(128,128,128,.35);opacity:.8}',
          '.dshlink-pill--on{background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.5);color:#16a34a;opacity:1}',
          '.dshlink-muted{margin:6px 0 0;opacity:.68}',
          '.dshlink-warn{margin:6px 0 0;color:#d97706}',
          '.dshlink-fp{margin:6px 0 0;opacity:.55;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;word-break:break-all}',
          '.dshlink-btn{appearance:none;border:1px solid rgba(128,128,128,.4);background:rgba(128,128,128,.08);color:inherit;border-radius:8px;padding:6px 12px;font:inherit;cursor:pointer}',
          '.dshlink-btn:disabled{opacity:.5;cursor:not-allowed}',
          '.dshlink-btn--primary{background:#2563eb;border-color:#2563eb;color:#fff}',
          '.dshlink-btn--danger{border-color:rgba(239,68,68,.55);color:#dc2626;background:rgba(239,68,68,.08)}',
          '.dshlink-btn--lg{padding:9px 20px;font-size:14px;font-weight:600}',
          '.dshlink-h{margin:0;font-size:14px;font-weight:600}',
          '.dshlink-cardHead{display:flex;align-items:center;justify-content:space-between;gap:12px}',
          '.dshlink-qrRow{display:flex;gap:20px;align-items:center;flex-wrap:wrap;margin-top:12px}',
          '.dshlink-qr{background:#fff;padding:10px;border-radius:12px;line-height:0;box-shadow:0 1px 2px rgba(0,0,0,.08)}',
          '.dshlink-qr svg{width:220px;height:220px;display:block}',
          '.dshlink-qrInfo{flex:1;min-width:220px}',
          '.dshlink-codeLabel{font-size:12px;opacity:.65}',
          '.dshlink-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:38px;font-weight:700;letter-spacing:4px;line-height:1.15;margin:2px 0 4px}',
          '.dshlink-addr{margin-top:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;opacity:.8}',
          '.dshlink-ipPick{display:flex;align-items:center;gap:8px;margin-top:8px;font-size:12px;opacity:.85}',
          '.dshlink-select,.dshlink-input{border:1px solid rgba(128,128,128,.35);background:rgba(128,128,128,.06);color:inherit;border-radius:8px;padding:6px 8px;font:inherit}',
          '.dshlink-input{flex:1;min-width:180px}',
          '.dshlink-input--code{flex:0 0 120px;min-width:100px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:3px}',
          '.dshlink-btnRow{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}',
          '.dshlink-list{list-style:none;margin:10px 0 0;padding:0;display:flex;flex-direction:column;gap:8px}',
          '.dshlink-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border:1px solid rgba(128,128,128,.2);border-radius:10px;flex-wrap:wrap}',
          '.dshlink-itemMain{display:flex;align-items:center;gap:8px;min-width:0}',
          '.dshlink-dot{width:8px;height:8px;border-radius:50%;background:rgba(128,128,128,.45);flex:0 0 8px}',
          '.dshlink-dot--on{background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.18)}',
          '.dshlink-itemName{font-weight:600}',
          '.dshlink-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;margin-top:2px;word-break:break-all}',
          '.dshlink-pairForm{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
          '.dshlink-payloadRow{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}',
          '.dshlink-banner{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-radius:10px;font-size:12px}',
          '.dshlink-banner--ok{background:rgba(34,197,94,.12);border:1px solid rgba(34,197,94,.35);color:#15803d}',
          '.dshlink-banner--error{background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.35);color:#b91c1c}',
          '.dshlink-x{border:0;background:transparent;color:inherit;cursor:pointer;font-size:14px}',
          '.dshlink-foot{margin:0;font-size:11px;opacity:.5}',
        ].join('');
        document.head.append(style);
      }

      function fmtRemain(ms) {
        var total = Math.max(0, Math.ceil(ms / 1000));
        var m = Math.floor(total / 60);
        var s = total % 60;
        return m + ':' + (s < 10 ? '0' : '') + s;
      }

      function makeApi() {
        function call(path, options) {
          var opts = options || {};
          var headers = { accept: 'application/json' };
          headers[GUARD] = '1';
          var init = { method: opts.method || 'GET', headers: headers, credentials: 'same-origin' };
          if (opts.json !== undefined) {
            headers['content-type'] = 'application/json';
            init.body = JSON.stringify(opts.json);
          }
          return fetch(ROUTE + path, init).then(function (res) {
            return res
              .json()
              .catch(function () {
                return null;
              })
              .then(function (body) {
                if (!body || body.ok !== true) {
                  var err = new Error((body && body.error) || 'HTTP ' + res.status);
                  err.code = body && body.code;
                  throw err;
                }
                return body;
              });
          });
        }
        return { call: call };
      }

      // ─── 页面 ────────────────────────────────────────────────────────────────
      function Section(props) {
        var t = typeof props.t === 'function' ? props.t : function (key) { return key; };
        var useState = React.useState;
        var useEffect = React.useEffect;
        var useRef = React.useRef;

        ensureCss();

        var apiRef = useRef(null);
        if (apiRef.current === null) apiRef.current = makeApi();

        var dataHook = useState(null);
        var data = dataHook[0];
        var setData = dataHook[1];
        var loadingHook = useState(true);
        var loading = loadingHook[0];
        var setLoading = loadingHook[1];
        var busyHook = useState('');
        var busy = busyHook[0];
        var setBusy = busyHook[1];
        var noticeHook = useState(null);
        var notice = noticeHook[0];
        var setNotice = noticeHook[1];
        var scanHook = useState(null);
        var scan = scanHook[0];
        var setScan = scanHook[1];
        var scanningHook = useState(false);
        var scanning = scanningHook[0];
        var setScanning = scanningHook[1];
        var pairHook = useState(null);
        var pairTarget = pairHook[0];
        var setPairTarget = pairHook[1];
        var codeHook = useState('');
        var pairCode = codeHook[0];
        var setPairCode = codeHook[1];
        var payloadHook = useState('');
        var payloadText = payloadHook[0];
        var setPayloadText = payloadHook[1];
        var confirmHook = useState(null);
        var unpairConfirm = confirmHook[0];
        var setUnpairConfirm = confirmHook[1];
        var tickHook = useState(Date.now());
        var tick = tickHook[0];
        var setTick = tickHook[1];
        var aliveRef = useRef(true);

        useEffect(function () {
          aliveRef.current = true;
          function pull() {
            return apiRef.current
              .call('/state')
              .then(function (s) {
                if (!aliveRef.current) return;
                setData(s);
                setLoading(false);
              })
              .catch(function (e) {
                if (!aliveRef.current) return;
                setLoading(false);
                setNotice({ kind: 'error', text: e.message || String(e) });
              });
          }
          void pull();
          var poll = setInterval(function () {
            void pull();
          }, 2000);
          var clock = setInterval(function () {
            if (aliveRef.current) setTick(Date.now());
          }, 1000);
          return function () {
            aliveRef.current = false;
            clearInterval(poll);
            clearInterval(clock);
          };
        }, []);

        function run(name, thunk, onOk) {
          setBusy(name);
          setNotice(null);
          return Promise.resolve()
            .then(thunk)
            .then(function (res) {
              if (!aliveRef.current) return;
              setBusy('');
              if (typeof onOk === 'function') onOk(res);
            })
            .catch(function (e) {
              if (!aliveRef.current) return;
              setBusy('');
              setNotice({ kind: 'error', text: e.message || String(e) });
            });
        }

        function reload() {
          setLoading(true);
          setNotice(null);
          void apiRef.current
            .call('/state')
            .then(function (s) {
              setData(s);
              setLoading(false);
            })
            .catch(function (e) {
              setLoading(false);
              setNotice({ kind: 'error', text: e.message || String(e) });
            });
        }

        function toggle() {
          if (busy) return;
          var running = !!(data && data.running);
          if (running) {
            run('off', function () { return apiRef.current.call('/off', { method: 'POST', json: {} }); }, function (s) {
              setData(s);
              setNotice({ kind: 'ok', text: t('stopped') });
            });
          } else {
            run('on', function () { return apiRef.current.call('/on', { method: 'POST', json: {} }); }, function (s) {
              setData(s);
              setNotice({ kind: 'ok', text: t('started') });
            });
          }
        }

        function refreshOffer(ip) {
          if (busy) return;
          run('refresh', function () {
            return apiRef.current.call('/refresh', { method: 'POST', json: ip ? { ip: ip } : {} });
          }, function (s) {
            setData(s);
            setNotice({ kind: 'ok', text: t('refreshed') });
          });
        }

        function copyPayload() {
          var payload = data && data.offer && data.offer.payload;
          if (!payload) return;
          try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(payload).then(
                function () { setNotice({ kind: 'ok', text: t('copied') }); },
                fallback
              );
              return;
            }
          } catch (e) {}
          fallback();
          function fallback() {
            try {
              var ta = document.createElement('textarea');
              ta.value = payload;
              ta.setAttribute('readonly', '');
              ta.style.position = 'fixed';
              ta.style.opacity = '0';
              document.body.appendChild(ta);
              ta.select();
              document.execCommand('copy');
              document.body.removeChild(ta);
              setNotice({ kind: 'ok', text: t('copied') });
            } catch (e) {
              setNotice({ kind: 'error', text: t('copyFail') });
            }
          }
        }

        function scanNearby() {
          setScanning(true);
          setNotice(null);
          setPairTarget(null);
          setPairCode('');
          apiRef.current
            .call('/discover', { method: 'POST', json: { timeoutMs: 1500 } })
            .then(function (res) {
              if (!aliveRef.current) return;
              setScanning(false);
              setScan(res.peers || []);
            })
            .catch(function (e) {
              if (!aliveRef.current) return;
              setScanning(false);
              setNotice({ kind: 'error', text: e.message || String(e) });
            });
        }

        function confirmPair(dev) {
          if (busy || !dev) return;
          if (!/^\d{6}$/.test(pairCode)) {
            setNotice({ kind: 'error', text: t('codePh') });
            return;
          }
          run('pair', function () {
            return apiRef.current.call('/pair', { method: 'POST', json: { host: dev.address, port: dev.port, code: pairCode } });
          }, function (res) {
            setData(res.state);
            setPairTarget(null);
            setPairCode('');
            setNotice({ kind: 'ok', text: t('pairOk') + (res.peer && res.peer.name ? ': ' + res.peer.name : '') });
          });
        }

        function pairByPayload() {
          if (busy || !payloadText.trim()) return;
          run('pair', function () {
            return apiRef.current.call('/pair', { method: 'POST', json: { payload: payloadText.trim() } });
          }, function (res) {
            setData(res.state);
            setPayloadText('');
            setNotice({ kind: 'ok', text: t('pairOk') + (res.peer && res.peer.name ? ': ' + res.peer.name : '') });
          });
        }

        function unpair(fp) {
          if (busy) return;
          if (unpairConfirm !== fp) {
            setUnpairConfirm(fp);
            return;
          }
          run('unpair', function () {
            return apiRef.current.call('/unpair', { method: 'POST', json: { peer: fp } });
          }, function (res) {
            setData(res.state);
            setUnpairConfirm(null);
            setNotice({ kind: 'ok', text: t('unpairDone') });
          });
        }

        function banner() {
          if (!notice) return null;
          return h(
            'div',
            { key: 'notice', className: 'dshlink-banner ' + (notice.kind === 'error' ? 'dshlink-banner--error' : 'dshlink-banner--ok') },
            h('span', null, notice.text),
            h('button', { type: 'button', className: 'dshlink-x', 'aria-label': 'close', onClick: function () { setNotice(null); } }, '×')
          );
        }

        if (!data) {
          return h(
            'div',
            { className: 'dshlink-root' },
            banner(),
            h('div', { className: 'dshlink-card' }, h('p', { className: 'dshlink-muted' }, loading ? t('loading') : t('loadFail')),
              loading ? null : h('button', { type: 'button', className: 'dshlink-btn', onClick: reload }, t('retry')))
          );
        }

        var running = !!data.running;
        var external = data.external;
        var offer = data.offer;
        var trusted = data.trusted || [];
        var localIps = data.local_ips || [];
        var remain = offer ? offer.expires_at - tick : 0;
        var codeText = offer ? String(offer.code || '').replace(/^(\d{3})(\d{3})$/, '$1 $2') : '';

        return h(
          'div',
          { className: 'dshlink-root' },
          banner(),
          // 顶部开关卡片
          h(
            'div',
            { key: 'hero', className: 'dshlink-card dshlink-hero' },
            h(
              'div',
              { className: 'dshlink-heroText' },
              h(
                'div',
                { className: 'dshlink-titleRow' },
                h('h3', { className: 'dshlink-title' }, t('title')),
                h('span', { className: 'dshlink-pill' + (running ? ' dshlink-pill--on' : '') }, running ? t('on') + ' · ' + (data.port || '') : t('off'))
              ),
              h('p', { className: 'dshlink-muted' }, running ? t('heroOn') + ' ' + (data.port || '') : t('heroOff')),
              external && !running
                ? h('p', { className: 'dshlink-warn' }, t('external') + ' pid=' + external.pid + ' port=' + external.port)
                : null,
              data.fp ? h('p', { className: 'dshlink-fp' }, t('fp') + ' ' + data.fp + (data.platform ? ' · ' + data.platform : '')) : null
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dshlink-btn ' + (running ? 'dshlink-btn--danger' : 'dshlink-btn--primary dshlink-btn--lg'),
                disabled: busy !== '' || (!!external && !running),
                onClick: toggle,
              },
              busy === 'on' ? t('starting') : busy === 'off' ? t('stopping') : running ? t('stopBtn') : t('startBtn')
            )
          ),
          // 二维码与配对码
          running && offer
            ? h(
                'div',
                { key: 'qr', className: 'dshlink-card' },
                h('h4', { className: 'dshlink-h' }, t('qrTitle')),
                h(
                  'div',
                  { className: 'dshlink-qrRow' },
                  h('div', { className: 'dshlink-qr', dangerouslySetInnerHTML: { __html: offer.qr_svg || '' } }),
                  h(
                    'div',
                    { className: 'dshlink-qrInfo' },
                    h('div', { className: 'dshlink-codeLabel' }, t('codeLabel')),
                    h('div', { className: 'dshlink-code' }, codeText),
                    h('div', { className: 'dshlink-muted' }, t('expires') + ' ' + (remain > 0 ? fmtRemain(remain) : t('expired'))),
                    h('div', { className: 'dshlink-addr' }, t('address') + ' ' + data.ip + ':' + data.port),
                    localIps.length > 1
                      ? h(
                          'label',
                          { className: 'dshlink-ipPick' },
                          t('ipPick'),
                          h(
                            'select',
                            {
                              className: 'dshlink-select',
                              value: data.ip,
                              disabled: busy !== '',
                              onChange: function (e) { refreshOffer(e.target.value); },
                            },
                            localIps.map(function (ip) { return h('option', { key: ip, value: ip }, ip); })
                          )
                        )
                      : null,
                    h(
                      'div',
                      { className: 'dshlink-btnRow' },
                      h('button', { type: 'button', className: 'dshlink-btn', disabled: busy !== '', onClick: function () { refreshOffer(); } }, t('refreshCode')),
                      h('button', { type: 'button', className: 'dshlink-btn', disabled: busy !== '', onClick: copyPayload }, t('copyPayload'))
                    ),
                    h('p', { className: 'dshlink-muted' }, t('qrHint'))
                  )
                )
              )
            : null,
          // 附近设备
          h(
            'div',
            { key: 'near', className: 'dshlink-card' },
            h(
              'div',
              { className: 'dshlink-cardHead' },
              h('h4', { className: 'dshlink-h' }, t('nearTitle')),
              h('button', { type: 'button', className: 'dshlink-btn', disabled: scanning, onClick: scanNearby }, scanning ? t('scanning') : t('scanBtn'))
            ),
            scan === null
              ? h('p', { className: 'dshlink-muted' }, t('scanHint'))
              : scan.length === 0
                ? h('p', { className: 'dshlink-muted' }, t('scanNone'))
                : h(
                    'ul',
                    { className: 'dshlink-list' },
                    scan.map(function (d) {
                      var editing = pairTarget && pairTarget.fp === d.fp;
                      return h(
                        'li',
                        { key: d.fp, className: 'dshlink-item' },
                        h(
                          'div',
                          { className: 'dshlink-itemMain' },
                          h('span', { className: 'dshlink-dot' }),
                          h(
                            'div',
                            null,
                            h('div', { className: 'dshlink-itemName' }, d.name || 'unknown'),
                            h('div', { className: 'dshlink-muted dshlink-mono' }, (d.platform || '?') + ' · ' + d.address + ':' + d.port)
                          )
                        ),
                        editing
                          ? h(
                              'div',
                              { className: 'dshlink-pairForm' },
                              h('input', {
                                className: 'dshlink-input dshlink-input--code',
                                placeholder: t('codePh'),
                                value: pairCode,
                                inputMode: 'numeric',
                                maxLength: 6,
                                autoFocus: true,
                                onChange: function (e) { setPairCode(String(e.target.value || '').replace(/[^0-9]/g, '')); },
                              }),
                              h('button', {
                                type: 'button',
                                className: 'dshlink-btn dshlink-btn--primary',
                                disabled: busy !== '' || pairCode.length !== 6,
                                onClick: function () { confirmPair(d); },
                              }, busy === 'pair' ? t('pairing') : t('pairBtn')),
                              h('button', {
                                type: 'button',
                                className: 'dshlink-btn',
                                onClick: function () { setPairTarget(null); setPairCode(''); },
                              }, t('cancel'))
                            )
                          : h('button', {
                              type: 'button',
                              className: 'dshlink-btn',
                              disabled: busy !== '',
                              onClick: function () { setPairTarget(d); setPairCode(''); },
                            }, t('pairBtn'))
                      );
                    })
                  ),
            h(
              'div',
              { className: 'dshlink-payloadRow' },
              h('input', {
                className: 'dshlink-input',
                placeholder: t('payloadPh'),
                value: payloadText,
                spellCheck: false,
                onChange: function (e) { setPayloadText(e.target.value); },
              }),
              h('button', {
                type: 'button',
                className: 'dshlink-btn',
                disabled: busy !== '' || !payloadText.trim(),
                onClick: pairByPayload,
              }, t('pairPayload'))
            )
          ),
          // 已配对设备
          h(
            'div',
            { key: 'peers', className: 'dshlink-card' },
            h('h4', { className: 'dshlink-h' }, t('peersTitle') + ' (' + trusted.length + ')'),
            trusted.length === 0
              ? h('p', { className: 'dshlink-muted' }, t('peersNone'))
              : h(
                  'ul',
                  { className: 'dshlink-list' },
                  trusted.map(function (p) {
                    return h(
                      'li',
                      { key: p.fp, className: 'dshlink-item' },
                      h(
                        'div',
                        { className: 'dshlink-itemMain' },
                        h('span', { className: 'dshlink-dot' + (p.online ? ' dshlink-dot--on' : '') }),
                        h(
                          'div',
                          null,
                          h('div', { className: 'dshlink-itemName' }, (p.name || 'unknown') + ' · ' + (p.online ? t('online') : t('offline'))),
                          h('div', { className: 'dshlink-muted dshlink-mono' }, p.fp + (p.address ? ' · ' + p.address : ''))
                        )
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshlink-btn' + (unpairConfirm === p.fp ? ' dshlink-btn--danger' : ''),
                          disabled: busy !== '',
                          onClick: function () { unpair(p.fp); },
                        },
                        unpairConfirm === p.fp ? t('unpairConfirm') : t('unpairBtn')
                      )
                    );
                  })
                )
          ),
          h('p', { key: 'foot', className: 'dshlink-foot' }, t('foot'))
        );
      }

      // 补充辞条（放在组件外定义以免遗漏）
      zh.unpairDone = '已解绑';
      en.unpairDone = 'Unpaired';

      // ─── cordis 装配 ─────────────────────────────────────────────────────────
      var inject = ['slots', 'locale'];

      function apply(ctx) {
        if (ctx.locale && typeof ctx.locale.register === 'function') {
          ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }); }, 'dsh-link: dictionaries');
        }
        var t =
          ctx.locale && typeof ctx.locale.bind === 'function'
            ? ctx.locale.bind(NS)
            : function (key) { return zh[key] || key; };
        // 注意：module 必须等于包名，DSH 插件页才会把这一分区挂到 dsh-link 这个插件条目下
        //（Settings 对话框的导航不校验 module，插件详情页的 settings.section 列表按 module 过滤）。
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-link',
              module: 'dsh-link',
              order: 46,
              label: function () { return t('nav'); },
              inject: function () { return { t: t }; },
            },
            Section
          );
        });
      }

      module.exports = { name: 'dsh-link', inject: inject, apply: apply };
      return module.exports;
    },
  });
})();
