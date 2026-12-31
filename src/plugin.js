/**
 * DSH 插件适配层（方案第一章、第二章第三节）。
 * DSH 插件 API 仍在 rc 阶段，这里只暴露与宿主无关的“9 个工具”定义：
 *   { name, description, parameters(JSON Schema 子集), handler(args) → Promise }
 * 宿主接入时按当前 DSH 的注册方式遍历 tools 即可；若 API 变更，只改这一层。
 */
import { parsePairPayload } from './identity.js';

export const TOOL_NAMES = [
  'peer_pair_offer',
  'peer_pair_accept',
  'peer_list',
  'peer_exec',
  'peer_job',
  'peer_fs',
  'peer_info',
  'peer_transfer',
  'peer_unpair'
];

const bool = { type: 'boolean' };

function need(args, key) {
  if (args?.[key] === undefined || args[key] === null || args[key] === '') {
    throw new Error(`缺少参数: ${key}`);
  }
  return args[key];
}

/**
 * @param {{daemon: import('./daemon.js').Daemon, version?: string}} opts
 */
export function createPlugin({ daemon, version = '0.5.1' }) {
  const tools = [
    {
      name: 'peer_pair_offer',
      description: '生成 6 位配对码与 dshlink:// 二维码载荷，5 分钟内有效、一次性。',
      parameters: {
        type: 'object',
        properties: { ip: { type: 'string', description: '本机局域网 IP，用于二维码载荷' } },
        required: []
      },
      handler: async (args = {}) => {
        const offer = await daemon.createOffer({ ip: args.ip });
        return { code: offer.code, payload: offer.payload, expires_at: offer.expiresAt };
      }
    },
    {
      name: 'peer_pair_accept',
      description: '接受配对：可传二维码载荷 dshlink://...，或手输 host + 6 位 code。扫码按 fp 带外 pin，手输走 TOFU。',
      parameters: {
        type: 'object',
        properties: {
          payload: { type: 'string', description: '二维码载荷 dshlink://ip:port?t=...&fp=...' },
          host: { type: 'string' },
          port: { type: 'number' },
          code: { type: 'string', description: '6 位配对码' },
          fp: { type: 'string', description: '可选：对端身份指纹（带外校验）' }
        },
        required: []
      },
      handler: async (args = {}) => {
        let host = args.host;
        let port = args.port || 47820;
        let code = args.code || null;
        let token = null;
        let fp = args.fp || null;
        if (args.payload) {
          const parsed = parsePairPayload(args.payload);
          if (!parsed) throw new Error('无法解析配对载荷');
          host = parsed.ip;
          port = parsed.port;
          token = parsed.token;
          fp = parsed.fp;
        }
        if (!host) throw new Error('缺少参数: host 或 payload');
        const res = await daemon.connectTo({ host, port, code, token, expectedFp: fp });
        return { paired: true, fp: res.fp, device: res.device, host, port };
      }
    },
    {
      name: 'peer_list',
      description: '列出对端与 self：在线状态、连接地址、各档能力、root 授权窗口与信任列表。',
      parameters: { type: 'object', properties: {} },
      handler: async () => daemon.listPeers()
    },
    {
      name: 'peer_exec',
      description: '在指定对端或 self 执行命令。shell 取 linux（proot bash）、shell（/system/bin/sh 或桌面 sh）、root（su / sudo，需授权窗口）。bg=true 转后台任务返回 job_id。',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string', description: '对端指纹或设备名；self 表示本机' },
          shell: { type: 'string', enum: ['linux', 'shell', 'root'], default: 'shell' },
          cmd: { type: 'string' },
          cwd: { type: 'string' },
          timeout: { type: 'number', description: '毫秒，默认 30000' },
          bg: bool,
          idempotent: bool,
          idempotency_key: { type: 'string' },
          rid: { type: 'string', description: '请求 id（重试时复用）' }
        },
        required: ['peer', 'cmd']
      },
      handler: async (args = {}) => {
        const params = {
          peer: args.peer,
          shell: args.shell || 'shell',
          cmd: need(args, 'cmd')
        };
        if (args.cwd) params.cwd = args.cwd;
        if (args.timeout) params.timeoutMs = args.timeout;
        if (args.bg) params.bg = true;
        if (args.idempotent) params.idempotent = true;
        if (args.idempotency_key) params.idempotency_key = args.idempotency_key;
        if (args.rid) params.rid = args.rid;
        return daemon.invoke('exec', params);
      }
    },
    {
      name: 'peer_job',
      description: '后台任务操作：action 取 status / output / kill / list。',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string', description: '任务所在对端，默认 self' },
          job_id: { type: 'string' },
          action: { type: 'string', enum: ['status', 'output', 'kill', 'list'], default: 'status' }
        },
        required: ['job_id']
      },
      handler: async (args = {}) => {
        const action = args.action || 'status';
        const params = { peer: args.peer || 'self', action };
        if (action !== 'list') params.job_id = need(args, 'job_id');
        return daemon.invoke('job', params);
      }
    },
    {
      name: 'peer_fs',
      description: '文件调查（默认只读）：kind 取 ls / stat / read / grep / find。',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string' },
          kind: { type: 'string', enum: ['ls', 'stat', 'read', 'grep', 'find'] },
          path: { type: 'string' },
          pattern: { type: 'string' },
          shell: { type: 'string', enum: ['linux', 'shell', 'root'] }
        },
        required: ['peer', 'kind', 'path']
      },
      handler: async (args = {}) => {
        const params = { peer: args.peer, kind: need(args, 'kind'), path: need(args, 'path') };
        if (args.pattern) params.pattern = args.pattern;
        if (args.shell) params.shell = args.shell;
        return daemon.invoke('fs', params);
      }
    },
    {
      name: 'peer_info',
      description: '设备画像（按节）：core（默认）、props、storage、packages、processes、ports、security，或 all。每节 32KB 截断，总和 256KB 截断。',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string' },
          sections: { type: 'string', description: '逗号分隔的节名或 all' },
          shell: { type: 'string' }
        },
        required: ['peer']
      },
      handler: async (args = {}) => {
        const params = { peer: args.peer };
        if (args.sections) params.sections = args.sections;
        if (args.shell) params.shell = args.shell;
        return daemon.invoke('info', params);
      }
    },
    {
      name: 'peer_transfer',
      description: '文件传输：direction 取 pull（从对端拉到本机）或 push（推到对端）；分块、sha256 校验、支持断点续传。',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string' },
          direction: { type: 'string', enum: ['pull', 'push'] },
          path: { type: 'string', description: 'pull 为对端路径，push 为本机路径' },
          dest: { type: 'string', description: 'pull 为本机目标，push 为对端目标；省略时取文件名' },
          offset: { type: 'number', description: 'pull 的起始偏移，省略时按已有目标文件自动续传' }
        },
        required: ['peer', 'direction', 'path']
      },
      handler: async (args = {}) => {
        const params = { peer: args.peer, direction: need(args, 'direction'), path: need(args, 'path') };
        if (args.dest) params.dest = args.dest;
        if (args.offset !== undefined) params.offset = args.offset;
        return daemon.invoke('transfer', params);
      }
    },
    {
      name: 'peer_unpair',
      description: '解除配对：移除信任、断开会话、清除地址与授权窗口。',
      parameters: {
        type: 'object',
        properties: { peer: { type: 'string', description: '对端指纹或设备名' } },
        required: ['peer']
      },
      handler: async (args = {}) => daemon.invoke('unpair', { peer: need(args, 'peer') })
    }
  ];

  return {
    manifest: {
      name: 'dsh-link',
      version,
      protocol: 1,
      description: 'DSH 内网双端调试插件：配对即直连，手机 root 自调与双向远程执行',
      tools: TOOL_NAMES
    },
    tools,
    /** 给插件宿主用的 name → handler 映射（宿主调用 handler(args) 即可） */
    handlers: Object.fromEntries(tools.map((t) => [t.name, t.handler]))
  };
}
