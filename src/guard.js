/**
 * 灾难性命令匹配（方案第五章第一节）。
 * 只识别破坏性操作，不分类别、不做白名单；命中即逐次确认，未命中一律放行。
 * 复合命令会拆开逐个匹配：; && || | 换行，$() 与反引号，以及 sh -c / su -c 的内层字符串。
 */

/** 顶层受保护目录：对这些目录本身（含 /* 通配）递归删除才算命中，子目录放行 */
const PROTECTED_TOP = new Set([
  '/',
  '/system',
  '/vendor',
  '/data',
  '/data/data',
  '/data/adb',
  '/sdcard',
  '/storage/emulated/0'
]);

const BLOCK_DEVICE = /^\/dev\/(block\/|sd|mmcblk|nvme|disk|mapper\/)/;

export function normalizeTarget(t) {
  if (!t) return t;
  let s = t.replace(/^["']|["']$/g, '');
  // 去掉末尾的 /* 或 /.（不是 /data/data/<pkg> 这种包级路径）
  s = s.replace(/\/\*+$/, '').replace(/\/+$/, '');
  if (s === '') s = '/';
  return s;
}

/** 引号感知的单条命令切分；不处理重定向拆分，重定向由写入类规则单独看原文 */
function splitList(cmd) {
  const out = [];
  let cur = '';
  let q = null;
  let depth = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q) {
      cur += ch;
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) {
        cur += cmd[++i];
      } else if (ch === q) {
        q = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      cur += ch + cmd[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' && i > 0 && cmd[i - 1] === '$') {
      depth++;
      cur += ch;
      continue;
    }
    if (ch === ')' && depth > 0) {
      depth--;
      cur += ch;
      continue;
    }
    if (depth === 0) {
      if (ch === ';' || ch === '\n') {
        out.push(cur);
        cur = '';
        continue;
      }
      if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
        out.push(cur);
        cur = '';
        i++;
        continue;
      }
      if (ch === '|') {
        out.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** 引号感知的 argv 切分 */
function tokenize(s) {
  const out = [];
  let cur = '';
  let q = null;
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q) {
        q = null;
      } else if (ch === '\\' && q === '"' && i + 1 < s.length) {
        cur += s[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      has = true;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      cur += s[++i];
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has || cur) out.push(cur);
  return out;
}

/** 取出 $() 与反引号里的内层命令，用于递归匹配 */
function extractSubstitutions(cmd) {
  const inner = [];
  let i = 0;
  while (i < cmd.length) {
    if (cmd[i] === '$' && cmd[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let q = null;
      while (j < cmd.length && depth > 0) {
        const c = cmd[j];
        if (q) {
          if (c === q) q = null;
        } else if (c === "'" || c === '"') {
          q = c;
        } else if (c === '(') depth++;
        else if (c === ')') depth--;
        j++;
      }
      inner.push(cmd.slice(i + 2, j - 1));
      i = j;
      continue;
    }
    if (cmd[i] === '`') {
      const j = cmd.indexOf('`', i + 1);
      if (j === -1) break;
      inner.push(cmd.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    i++;
  }
  return inner;
}

const RULES = [
  {
    id: 'rm_recursive_top',
    test: (argv) => {
      if (argv[0] !== 'rm') return false;
      const recursive = argv.slice(1).some((a) => a === '--recursive' || /^-[a-zA-Z]*[rR]/.test(a));
      if (!recursive) return false;
      return argv.slice(1).filter((a) => !a.startsWith('-')).some((t) => PROTECTED_TOP.has(normalizeTarget(t)));
    }
  },
  { id: 'dd_block_device', test: (argv) => argv[0] === 'dd' && argv.slice(1).some((a) => /^of=/.test(a) && BLOCK_DEVICE.test(a.slice(3))) },
  { id: 'mkfs', test: (argv) => /^mkfs(\.|$)/.test(argv[0] || '') },
  { id: 'fastboot', test: (argv) => argv[0] === 'fastboot' },
  {
    id: 'mount_remount',
    test: (argv) => argv[0] === 'mount' && argv.some((a) => a === 'remount' || /^remount[,\/]/.test(a) || /-o.*remount/.test(a))
  },
  { id: 'pm_uninstall', test: (argv) => argv[0] === 'pm' && argv[1] === 'uninstall' },
  {
    id: 'settings_lock',
    test: (argv) => argv[0] === 'settings' && argv[1] === 'put' && argv.some((a) => /lockscreen|screen_lock/i.test(a))
  },
  {
    id: 'write_system_vendor',
    test: (argv) => {
      const verb = argv[0];
      const targets = argv.slice(1).filter((a) => !a.startsWith('-'));
      const hit = (s) => /^\/(system|vendor)(\/|$)/.test(s);
      if (verb === 'tee') return targets.some(hit);
      if (verb === 'cp' || verb === 'mv' || verb === 'install') return targets.length > 0 && hit(targets[targets.length - 1]);
      if (verb === 'sed') return argv.includes('-i') && targets.some(hit);
      return false;
    }
  }
];

function checkSimple(seg, hits, depth = 0) {
  if (depth > 4) return;
  // 重定向写入 /system 或 /vendor
  if (/>>?\s*["']?\/(system|vendor)(\/|\b)/.test(seg)) {
    hits.push({ rule: 'write_system_vendor', command: seg });
  }
  const argv = tokenize(seg);
  if (!argv.length) return;

  // 跳过前置赋值与包装命令
  let i = 0;
  while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i])) i++;
  let a = argv.slice(i);
  while (a.length && (a[0] === 'env' || a[0] === 'command' || a[0] === 'sudo' || a[0] === 'nohup' || a[0] === 'timeout')) {
    a = a.slice(1);
    while (a.length && a[0].startsWith('-')) a = a.slice(1);
  }
  if (!a.length) return;
  const verb = a[0].split('/').pop();

  // sh/bash/zsh/dash/ash/busybox -c "..." 的内层命令
  if (['sh', 'bash', 'zsh', 'dash', 'ash', 'busybox'].includes(verb)) {
    const idx = a.findIndex((x, k) => k > 0 && x === '-c');
    if (idx !== -1 && a[idx + 1]) {
      visit(a[idx + 1], hits, depth + 1);
      return;
    }
  }
  // su -c "..." 或 su root -c "..."
  if (verb === 'su') {
    const idx = a.findIndex((x) => x === '-c');
    if (idx !== -1 && a[idx + 1]) {
      visit(a[idx + 1], hits, depth + 1);
      return;
    }
  }

  const normalized = [verb, ...a.slice(1)];
  for (const r of RULES) {
    if (r.test(normalized)) hits.push({ rule: r.id, command: seg });
  }
}

function visit(cmd, hits, depth = 0) {
  if (depth > 6) return;
  for (const seg of splitList(cmd)) {
    checkSimple(seg, hits, depth);
  }
  for (const sub of extractSubstitutions(cmd)) {
    visit(sub, hits, depth + 1);
  }
}

/** 判断一条命令是否命中灾难规则；返回命中明细供确认弹窗展示 */
export function checkDanger(cmd) {
  const hits = [];
  visit(String(cmd ?? ''), hits);
  // 去重（同一规则同一片段只报一次）
  const uniq = [];
  const seen = new Set();
  for (const h of hits) {
    const k = h.rule + '\u0000' + h.command;
    if (!seen.has(k)) {
      seen.add(k);
      uniq.push(h);
    }
  }
  return { danger: uniq.length > 0, hits: uniq };
}

export const __test__ = { splitList, tokenize, normalizeTarget, PROTECTED_TOP };
