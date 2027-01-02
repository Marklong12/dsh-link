/**
 * 插件页的宿主 HTTP 通道：`/dsh-link/api/*`。
 * webServer.register 本身不做认证/来源校验，这里统一校验同源与自定义请求头。
 */
export const ROUTE_PREFIX = '/dsh-link/api';
export const GUARD_HEADER = 'x-dsh-link';
const MAX_BODY_BYTES = 1024 * 1024;

export function guardRequest(headers = {}) {
  if (String(headers[GUARD_HEADER] || headers[GUARD_HEADER.toUpperCase()] || '') !== '1') return false;
  const site = headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = headers.origin;
  const host = headers.host;
  if (origin && host) {
    try {
      if (new URL(origin).host !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload ?? { ok: false, error: 'empty' });
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

export function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish({ ok: false, status: 413, error: 'request body too large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return finish({ ok: true, body: {} });
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return finish({ ok: true, body: {} });
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return finish({ ok: false, status: 400, error: 'request body must be a JSON object' });
        }
        finish({ ok: true, body: parsed });
      } catch (e) {
        finish({ ok: false, status: 400, error: `invalid JSON body: ${e.message}` });
      }
    });
    req.on('error', (e) => finish({ ok: false, status: 400, error: String(e?.message || e) }));
  });
}

const ACTIONS = {
  'GET /state': (panel) => panel.state(),
  'POST /on': (panel, body) => panel.start(body),
  'POST /off': (panel) => panel.stop(),
  'POST /refresh': (panel, body) => panel.refresh(body),
  'POST /discover': (panel, body) => panel.discover(body),
  'POST /pair': (panel, body) => panel.pair(body),
  'POST /unpair': (panel, body) => panel.unpair(body)
};

export function createRouteHandler(panel, { log = () => {} } = {}) {
  return async function handler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {}
    if (pathname !== ROUTE_PREFIX && !pathname.startsWith(`${ROUTE_PREFIX}/`)) {
      sendJson(res, 404, { ok: false, error: `outside ${ROUTE_PREFIX}` });
      return;
    }
    if (!guardRequest(req.headers || {})) {
      sendJson(res, 403, { ok: false, error: `missing or invalid ${GUARD_HEADER} request guard` });
      return;
    }
    const sub = pathname.slice(ROUTE_PREFIX.length) || '/';
    const key = `${method} ${sub}`;
    const action = ACTIONS[key];
    if (!action) {
      const known = Object.keys(ACTIONS).some((k) => k.endsWith(` ${sub}`));
      sendJson(res, known ? 405 : 404, { ok: false, error: `no such endpoint: ${method} ${sub}` });
      return;
    }
    let body = {};
    if (method === 'POST') {
      const ct = String(req.headers?.['content-type'] || '');
      if (!ct.toLowerCase().includes('application/json')) {
        sendJson(res, 415, { ok: false, error: 'POST requires content-type: application/json' });
        return;
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendJson(res, parsed.status || 400, { ok: false, error: parsed.error });
        return;
      }
      body = parsed.body;
    }
    try {
      const result = await action(panel, body);
      sendJson(res, 200, result);
    } catch (e) {
      log(`${key} failed: ${e?.code || ''} ${e?.message || e}`);
      sendJson(res, 200, { ok: false, code: e?.code || 'E_INTERNAL', error: e?.message || String(e) });
    }
  };
}
