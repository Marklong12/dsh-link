/**
 * root 档授权窗口（方案第五章第二节）。
 * - 一个开关：允许 / 拒绝；窗口 30 分钟，自批准时起算，不随使用续期
 * - 只有显式 grant 才开启下一个窗口；新建 DSH 会话不重置、不继承
 * - 接口上没有 self / 来源参数：本机 self 调用与跨网调用共用同一个 scope，天然不是免确认通道
 * - 锁屏时不允许确认；没有界面或不可前台确认时一律按拒绝处理
 */
import { LinkError } from './errors.js';
import { LIMITS } from './protocol.js';

export class ApprovalGate {
  constructor(opts = {}) {
    this.ttlMs = opts.ttlMs ?? LIMITS.APPROVAL_TTL_MS;
    this.now = opts.now || (() => Date.now());
    this.windows = new Map(); // scope -> { grantedAt, expiresAt, approveCount }
  }

  /** 只看窗口，不谈确认：给 peer_list / 日志展示用 */
  status(scope) {
    const w = this.windows.get(scope);
    const now = this.now();
    if (!w || now >= w.expiresAt) {
      return { warm: false, remainingMs: 0 };
    }
    return { warm: true, remainingMs: w.expiresAt - now };
  }

  /**
   * 一次调用的判定。danger=true 时即使窗口内也要求逐次确认。
   * self 与远程调用传入同一个 scope，调用方无从跳过。
   */
  evaluate(scope, { danger = false } = {}) {
    if (danger) return { decision: 'confirm', reason: 'danger_command' };
    const st = this.status(scope);
    if (st.warm) return { decision: 'allow', reason: 'window', remainingMs: st.remainingMs };
    return { decision: 'confirm', reason: 'window_expired' };
  }

  /**
   * 用户点“允许”。locked=true（锁屏）或无前台界面（front=false）时直接拒绝。
   * 注意：窗口从此刻重新起算，且只有这一次显式批准才续期。
   */
  grant(scope, { locked = false, front = true } = {}) {
    if (locked) throw new LinkError('E_APPROVAL_DENIED', 'locked screen cannot confirm');
    if (!front) throw new LinkError('E_APPROVAL_DENIED', 'no foreground UI to confirm');
    const now = this.now();
    const w = {
      grantedAt: now,
      expiresAt: now + this.ttlMs,
      approveCount: (this.windows.get(scope)?.approveCount || 0) + 1
    };
    this.windows.set(scope, w);
    return { ...w };
  }

  /** 显式拒绝：清掉窗口，之后仍需重新批准 */
  deny(scope) {
    this.windows.delete(scope);
  }

  revoke(scope) {
    this.windows.delete(scope);
  }

  revokeAll() {
    this.windows.clear();
  }

  snapshot() {
    const now = this.now();
    return [...this.windows.entries()].map(([scope, w]) => ({
      scope,
      warm: now < w.expiresAt,
      remainingMs: Math.max(0, w.expiresAt - now),
      approveCount: w.approveCount
    }));
  }
}
