/**
 * 错误码表，与方案第六章第二节一一对应。
 * retryable: true / false / 'partial'（仅幂等或未派发的请求可重试）
 */
export const ERRORS = {
  E_APPROVAL_DENIED: { retryable: false, message: '用户拒绝或 60 秒未确认' },
  E_TIMEOUT: { retryable: true, message: '命令超时，进程组已终止' },
  E_DISCONNECTED: { retryable: 'partial', message: '连接中断，结果未知' },
  E_UNKNOWN_STATE: { retryable: false, message: '重启或断线后无法确认是否执行' },
  E_RESULT_EXPIRED: { retryable: false, message: '完成结果已过缓存期' },
  E_SU_UNAVAILABLE: { retryable: false, message: '目标 root 档不可用' },
  E_TIER_UNAVAILABLE: { retryable: false, message: '该平台没有此档' },
  E_REMOTE_ROOT_DENIED: { retryable: false, message: '对端发起的桌面 root 请求被拒' },
  E_SELINUX_DENIED: { retryable: false, message: 'SELinux 拒绝访问' },
  E_TRUNCATED: { retryable: 'partial', message: '输出已截断，前缀已返回' },
  E_OUTPUT_GONE: { retryable: false, message: '落盘文件过期或被清理' },
  E_PEER_OFFLINE: { retryable: true, message: '对端不在线' },
  E_BUSY: { retryable: true, message: '并发或队列已满' },
  E_PAIR_EXPIRED: { retryable: false, message: '配对码已过期' },
  E_PROTOCOL_MISMATCH: { retryable: false, message: '协议版本不兼容' }
};

export class LinkError extends Error {
  constructor(code, detail = '') {
    const meta = ERRORS[code] || { retryable: false, message: code };
    super(detail ? `${meta.message}: ${detail}` : meta.message);
    this.name = 'LinkError';
    this.code = code;
    this.retryable = meta.retryable;
    this.detail = detail;
  }

  toJSON() {
    return { code: this.code, message: this.message, detail: this.detail, retryable: this.retryable };
  }
}

export function errorPayload(err) {
  if (err instanceof LinkError) return err.toJSON();
  return { code: 'E_INTERNAL', message: err?.message || String(err), detail: '', retryable: false };
}
