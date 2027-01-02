/**
 * DSH 宿主半侧入口（package.json 的 `exports["."]` 与 cordis.patch.yml 的行名都是 dsh-link）。
 * 职责：
 *   1. 在 DSH Web Host 上挂 `/dsh-link/api/*`，给设置页里的「设备直连」页供数；
 *   2. 把 src/plugin.js 的 11 个工具注册进 ctx.tools（如果宿主提供）；
 *   3. 插件卸载时停掉本进程内的 daemon。
 * 页面本身（设置 › 设备直连）在 dsh/client.js。
 */
import { createPlugin } from '../src/plugin.js';
import { LinkPanel } from './api.js';
import { installDshGo } from './go.js';
import { ROUTE_PREFIX, createRouteHandler } from './route.js';

export const name = 'dsh-link';
// 静态声明注入：Cordis 的 capability 代理只有声明过的服务才可访问。
// webServer 用于挂 /dsh-link/api，tools 用于把 11 个 peer_* 工具注册给模型。
export const inject = ['webServer', 'tools'];

function loggerOf(ctx) {
  const raw = ctx?.logger;
  if (raw && typeof raw.info === 'function') return (m) => raw.info(`[dsh-link] ${m}`);
  return () => {};
}

function installRoute(ctx, panel, logger) {
  let webserver = ctx?.webServer;
  if (!webserver && typeof ctx?.get === 'function') {
    try {
      webserver = ctx.get('webServer');
    } catch (e) {
      logger(`webServer unavailable: ${e?.message || e}`);
    }
  }
  if (!webserver || typeof webserver.register !== 'function') {
    logger(`webServer service unavailable; ${ROUTE_PREFIX} is not served`);
    return false;
  }
  const handler = createRouteHandler(panel, { log: logger });
  try {
    const register = () => webserver.register({ kind: 'prefix', path: ROUTE_PREFIX, handler });
    if (typeof ctx.effect === 'function') ctx.effect(register, 'dsh-link route');
    else register();
    logger(`route ${ROUTE_PREFIX} registered`);
    return true;
  } catch (e) {
    logger(`cannot register ${ROUTE_PREFIX}: ${e?.message || e}`);
    return false;
  }
}

function registerTools(ctx, panel, logger) {
  let tools = ctx?.tools;
  if (!tools && typeof ctx?.get === 'function') {
    try {
      tools = ctx.get('tools');
    } catch {}
  }
  if (!tools || typeof tools.register !== 'function') {
    logger('tools service unavailable; model tools are not registered');
    return;
  }
  const plugin = createPlugin({ daemon: panel.daemon });
  for (const t of plugin.tools) {
    const def = {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => t.handler(args || {})
    };
    try {
      const register = () => tools.register(def);
      if (typeof ctx.effect === 'function') ctx.effect(register, `dsh-link tool ${t.name}`);
      else register();
    } catch (e) {
      logger(`register tool ${t.name} failed: ${e?.message || e}`);
    }
  }
}

export function apply(ctx, config = {}) {
  const logger = loggerOf(ctx);
  const panel = new LinkPanel({
    dir: config?.dir || undefined,
    name: config?.name || undefined,
    log: logger
  });
  installRoute(ctx, panel, logger);
  registerTools(ctx, panel, logger);
  // DSH Go 手机端宿主：原生面板 + 状态条（没有 dsh-go-bridge 的主机回调不会执行）
  installDshGo(ctx, panel, { log: logger });
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => panel.dispose(), 'dsh-link daemon');
  }
}
