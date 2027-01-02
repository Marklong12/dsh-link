/**
 * 传输层（方案第二章）：WSS + 应用层加密 + stream 多路复用。
 * 握手：明文 hello / welcome 交换临时 X25519 公钥与 ed25519 身份证明，
 *      用 HKDF 派生双向会话密钥，之后所有帧均为 AES-256-GCM 密文。
 * 一条连接内两个方向完全对等：双方都能发 req、都能回 res、都支持 chunk 流式。
 */
import https from 'node:https';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { LinkError, errorPayload } from '../errors.js';
import { PROTO, MIN_PROTO, LIMITS, negotiate } from '../protocol.js';
import { makeEphemeral, deriveSession, seal, open, fingerprint, sign, verify } from '../identity.js';
import { certFingerprint } from './tls.js';

const HANDSHAKE_TIMEOUT_MS = 10_000;

const sigPayload = (proto, eph, pub) => `dshlink-hello|${proto}|${eph}|${pub}`;

function makeHello(identity, ephemeral, extra = {}) {
  return {
    t: 'hello',
    proto: PROTO,
    min: MIN_PROTO,
    pub: identity.pub,
    eph: ephemeral.pub,
    sig: sign(identity.priv, sigPayload(PROTO, ephemeral.pub, identity.pub)),
    ...extra
  };
}

class Session extends EventEmitter {
  constructor(ws, keys, { onRequest, device } = {}) {
    super();
    this.ws = ws;
    this.keys = keys;
    this.onRequest = onRequest;
    this.device = device;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
    this.lastPong = Date.now();

    ws.on('message', (data) => this._onRaw(data));
    ws.on('close', () => this._teardown('E_DISCONNECTED'));
    ws.on('error', () => this._teardown('E_DISCONNECTED'));

    this.heartbeat = setInterval(() => {
      if (this.closed) return;
      if (Date.now() - this.lastPong > LIMITS.HEARTBEAT_MS * 2.5) {
        this._teardown('E_DISCONNECTED', 'heartbeat timeout');
        try {
          ws.terminate();
        } catch {}
        return;
      }
      this._sendPlain({ t: 'ping' });
    }, LIMITS.HEARTBEAT_MS);
    if (this.heartbeat.unref) this.heartbeat.unref();
  }

  _sendPlain(obj) {
    try {
      this.ws.send(JSON.stringify(obj));
    } catch {}
  }

  send(obj) {
    if (this.closed) throw new LinkError('E_DISCONNECTED');
    this._sendPlain({ t: 'enc', d: seal(this.keys.send, obj) });
  }

  _onRaw(data) {
    let frame;
    try {
      frame = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (frame.t === 'ping') return this._sendPlain({ t: 'pong' });
    if (frame.t === 'pong') {
      this.lastPong = Date.now();
      return;
    }
    if (frame.t === 'bye') return this._teardown('E_DISCONNECTED', frame.reason || 'bye');
    if (frame.t !== 'enc') return;
    let msg;
    try {
      msg = open(this.keys.recv, frame.d);
    } catch {
      return; // 解密失败直接丢弃，不回复，避免放大
    }
    this._onFrame(msg);
  }

  _onFrame(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'chunk') {
      const p = this.pending.get(msg.id);
      p?.onChunk?.(msg.stream, msg.data);
      return;
    }
    if (msg.t === 'res') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else {
        const e = new LinkError(msg.error?.code || 'E_INTERNAL', msg.error?.detail || '');
        e.message = msg.error?.message || e.message;
        p.reject(e);
      }
      return;
    }
    if (msg.t === 'req') {
      this._handleRequest(msg);
      return;
    }
    if (msg.t === 'cancel') {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        p.reject(new LinkError('E_DISCONNECTED', 'cancelled'));
      }
    }
  }

  async _handleRequest(msg) {
    const { id, method, params } = msg;
    const chunk = (stream, data) => this.send({ t: 'chunk', id, stream, data });
    try {
      if (!this.onRequest) throw new LinkError('E_INTERNAL', `no handler for ${method}`);
      const result = await this.onRequest(method, params ?? {}, { chunk, id, session: this });
      this._safeSend({ t: 'res', id, ok: true, result });
    } catch (e) {
      this._safeSend({ t: 'res', id, ok: false, error: errorPayload(e) });
    }
  }

  /** 处理函数里可能主动关闭会话（例如对端解绑），此时回包已经发不出去，不视为错误 */
  _safeSend(obj) {
    try {
      this.send(obj);
    } catch {}
  }

  request(method, params = {}, opts = {}) {
    if (this.closed) return Promise.reject(new LinkError('E_DISCONNECTED'));
    const id = ++this.nextId;
    const { timeoutMs, onChunk } = opts;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new LinkError('E_TIMEOUT', `rpc ${method}`));
          }, timeoutMs)
        : null;
      this.pending.set(id, { resolve, reject, onChunk, timer });
      try {
        this.send({ t: 'req', id, method, params });
      } catch (e) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(e);
      }
    });
  }

  _teardown(code, detail = '') {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new LinkError(code, detail));
    }
    this.pending.clear();
    this.emit('close', { code, detail });
  }

  close(reason = 'bye') {
    if (this.closed) return;
    try {
      this._sendPlain({ t: 'bye', reason });
    } catch {}
    try {
      this.ws.close();
    } catch {}
    this._teardown('E_DISCONNECTED', reason);
  }
}

/**
 * 启动服务端。authorize(hello) 返回 true 表示允许配对/接入；
 * 抛 LinkError 则回 reject 帧并断开。接入成功后把对端公钥 pin 进 trust。
 */
export function startServer({
  identity,
  trust,
  tls,
  host = '0.0.0.0',
  port = 0,
  authorize,
  onRequest,
  device = {},
  log = () => {}
}) {
  const emitter = new EventEmitter();
  const httpsServer = https.createServer({ key: tls.key, cert: tls.cert });
  const wss = new WebSocketServer({ server: httpsServer, maxPayload: 8 * 1024 * 1024 });
  const sessions = new Set();

  wss.on('connection', (ws, req) => {
    const timer = setTimeout(() => ws.close(1008, 'handshake timeout'), HANDSHAKE_TIMEOUT_MS);
    let done = false;
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeListener('message', onFirst);
      ws.removeListener('close', onClose);
    };
    const onClose = () => {
      cleanup();
    };
    const onFirst = async (data) => {
      if (done) return;
      done = true;
      cleanup();
      try {
        const hello = JSON.parse(data.toString('utf8'));
        if (hello.t !== 'hello') throw new LinkError('E_PROTOCOL_MISMATCH', 'expected hello');
        negotiate({ proto: PROTO, min: MIN_PROTO }, { proto: hello.proto, min: hello.min });
        if (!verify(hello.pub, sigPayload(hello.proto, hello.eph, hello.pub), hello.sig)) {
          throw new LinkError('E_APPROVAL_DENIED', 'bad hello signature');
        }
        const eph = makeEphemeral();
        const shared = eph.shared(hello.eph);
        const salt = crypto.randomBytes(16).toString('hex');
        const fp = fingerprint(hello.pub);

        // 已 pin 的设备必须指纹一致；未 pin 的由 authorize 决定（配对码 / token / TOFU）
        if (trust.entries[fp] && trust.entries[fp].pub !== hello.pub) {
          throw new LinkError('E_APPROVAL_DENIED', 'pinned public key changed');
        }
        if (authorize) await authorize(hello, { fp, remote: req.socket.remoteAddress });
        if (!trust.entries[fp]) trust.pin(fp, hello.pub, hello.pair?.mode === 'code' ? 'code' : 'tofu');

        ws.send(
          JSON.stringify({
            t: 'welcome',
            proto: PROTO,
            min: MIN_PROTO,
            pub: identity.pub,
            eph: eph.pub,
            salt,
            fp: certFingerprint(tls.cert),
            device
          })
        );
        const keys = deriveSession(shared, salt, 'server');
        const session = new Session(ws, keys, { onRequest, device: hello.device });
        session.peer = { fp, pub: hello.pub, device: hello.device || {} };
        sessions.add(session);
        session.on('close', () => sessions.delete(session));
        emitter.emit('session', session);
      } catch (e) {
        try {
          ws.send(JSON.stringify({ t: 'reject', code: e.code || 'E_INTERNAL', detail: e.detail || e.message }));
        } catch {}
        try {
          ws.close(1008);
        } catch {}
      }
    };
    ws.on('message', onFirst);
    ws.on('close', onClose);
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    // ws 会把底层 httpsServer 的 listen 错误再转发一次；两个都监听并去重，
    // 否则 EADDRINUSE 会作为未处理的 error 事件直接崩进程（调用方也无法回退端口）。
    const fail = (e) => {
      if (settled) return;
      settled = true;
      try {
        wss.close();
      } catch {}
      try {
        httpsServer.close();
      } catch {}
      reject(e);
    };
    httpsServer.once('error', fail);
    wss.on('error', (e) => {
      if (!settled) fail(e);
      else log(`ws server error: ${e?.message || e}`);
    });
    httpsServer.listen(port, host, () => {
      if (settled) return;
      settled = true;
      httpsServer.removeListener('error', fail);
      httpsServer.on('error', (e) => log(`https server error: ${e?.message || e}`));
      const actual = httpsServer.address().port;
      log(`listening ${host}:${actual}`);
      resolve({
        port: actual,
        httpsServer,
        wss,
        sessions,
        on: (...a) => emitter.on(...a),
        once: (...a) => emitter.once(...a),
        close() {
          for (const s of sessions) s.close('server closing');
          wss.close();
          httpsServer.closeAllConnections?.();
          httpsServer.close();
        }
      });
    });
  });
}

/**
 * 主动连接。expectedFp 优先于 trust：扫码路径用二维码里的 fp 做带外校验，
 * 手输路径 expectedFp 为空则按 TOFU（首次 pin，之后校验）。
 */
export function connect({
  url,
  identity,
  trust,
  expectedFp = null,
  pair = null,
  device = {},
  onRequest,
  timeoutMs = 10_000
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(url, { rejectUnauthorized: false });
    const fail = (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {}
      reject(e instanceof LinkError ? e : new LinkError('E_DISCONNECTED', String(e?.message || e)));
    };
    const timer = setTimeout(() => fail(new LinkError('E_TIMEOUT', 'connect timeout')), timeoutMs);

    ws.on('open', () => {
      try {
        const hostKey = `cert:${new URL(url).hostname}`;
        const peerFp = certFingerprint(ws._socket.getPeerCertificate(true).raw);
        const pinnedCert = trust.entries[hostKey]?.fp;
        if (pinnedCert && pinnedCert !== peerFp) {
          return fail(new LinkError('E_APPROVAL_DENIED', 'pinned cert fingerprint changed'));
        }
        const eph = makeEphemeral();
        const hello = makeHello(identity, eph, { device, ...(pair ? { pair } : {}) });
        ws.send(JSON.stringify(hello));
        ws.removeAllListeners('message');
        ws.on('message', (data) => {
          let msg;
          try {
            msg = JSON.parse(data.toString('utf8'));
          } catch {
            return;
          }
          if (msg.t === 'reject') {
            return fail(new LinkError(msg.code || 'E_APPROVAL_DENIED', msg.detail || 'rejected'));
          }
          if (msg.t !== 'welcome') return;
          clearTimeout(timer);
          try {
            negotiate({ proto: PROTO, min: MIN_PROTO }, { proto: msg.proto, min: msg.min });
            const idFp = fingerprint(msg.pub);
            // 二维码里的 fp 是设备身份指纹：扫码路径据此做带外校验，手输路径为空即 TOFU
            if (expectedFp && idFp !== expectedFp) {
              throw new LinkError('E_APPROVAL_DENIED', 'identity fingerprint mismatch');
            }
            if (trust.entries[idFp] && trust.entries[idFp].pub !== msg.pub) {
              throw new LinkError('E_APPROVAL_DENIED', 'pinned public key changed');
            }
            trust.pin(idFp, msg.pub, expectedFp ? 'outofband' : 'tofu');
            // 证书指纹单独记一份，用于下次连接的通道完整性校验
            const hostKey2 = `cert:${new URL(url).hostname}`;
            trust.entries[hostKey2] = {
              name: hostKey2,
              pub: null,
              fp: certFingerprint(ws._socket.getPeerCertificate(true).raw),
              via: expectedFp ? 'outofband' : 'tofu'
            };
            const keys = deriveSession(eph.shared(msg.eph), msg.salt, 'client');
            const session = new Session(ws, keys, { onRequest, device: msg.device });
            session.peer = { fp: fingerprint(msg.pub), pub: msg.pub, device: msg.device || {} };
            settled = true;
            resolve(session);
          } catch (e) {
            fail(e);
          }
        });
      } catch (e) {
        fail(e);
      }
    });
    ws.on('error', (e) => fail(new LinkError('E_DISCONNECTED', String(e.message || e))));
    ws.on('close', () => fail(new LinkError('E_DISCONNECTED', 'closed before welcome')));
  });
}

export { Session };
