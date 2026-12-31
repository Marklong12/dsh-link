/**
 * 并发闸门（方案第六章第三节）。
 * - 单连接 / 单 daemon 最多 8 条并发 stream，超出立即 E_BUSY
 * - root 档串行（并发 1），排队等待超过 rootWaitMs（默认 60s）返回 E_BUSY
 */
import { LinkError } from './errors.js';
import { LIMITS } from './protocol.js';

export class ConcurrencyGate {
  constructor(opts = {}) {
    this.maxStreams = opts.maxStreams ?? LIMITS.MAX_STREAMS;
    this.rootConcurrency = opts.rootConcurrency ?? LIMITS.ROOT_CONCURRENCY;
    this.rootWaitMs = opts.rootWaitMs ?? LIMITS.ROOT_QUEUE_WAIT_MS;
    this.active = 0;
    this.activeRoot = 0;
    this.queue = []; // { resolve, reject, timer }
  }

  /**
   * 获取一个执行槽位；kind='root' 时额外受 root 串行约束。
   * 返回 release 函数（幂等，重复调用不会重复释放）。
   */
  acquire(kind = 'normal') {
    if (this.active >= this.maxStreams) {
      return Promise.reject(new LinkError('E_BUSY', `并发已达 ${this.maxStreams}`));
    }
    if (kind === 'root' && this.activeRoot >= this.rootConcurrency) {
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve: () => {
            clearTimeout(waiter.timer);
            this._takeSlot('root');
            resolve(this._makeRelease('root'));
          },
          timer: null
        };
        waiter.timer = setTimeout(() => {
          const i = this.queue.indexOf(waiter);
          if (i !== -1) this.queue.splice(i, 1);
          reject(new LinkError('E_BUSY', `root 队列等待超过 ${this.rootWaitMs}ms`));
        }, this.rootWaitMs);
        this.queue.push(waiter);
      });
    }
    this._takeSlot(kind);
    return Promise.resolve(this._makeRelease(kind));
  }

  _takeSlot(kind) {
    this.active++;
    if (kind === 'root') this.activeRoot++;
  }

  _makeRelease(kind) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      if (kind === 'root') this.activeRoot--;
      this._drain();
    };
  }

  _drain() {
    while (this.queue.length && this.active < this.maxStreams) {
      const next = this.queue.shift();
      next.resolve();
    }
  }

  snapshot() {
    return { active: this.active, activeRoot: this.activeRoot, queued: this.queue.length };
  }
}
