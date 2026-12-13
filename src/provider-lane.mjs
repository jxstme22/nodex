import { AppError } from './errors.mjs';

// One lane per upstream, shared across all workspace calls on this gateway.
// Reserve provider quota only on dispatch, never for a job that expired in the queue.
export class ProviderLane {
  #queue = [];
  #active = 0;
  #next = 0;
  #resume = 0;
  #timer;

  constructor({ spacing, name, code }) {
    this.spacing = spacing;
    this.busy = () => new AppError(name + ' is temporarily busy.', { code, status: 429 });
  }

  get cooling() { return this.#resume > performance.now(); }

  cool(retryAfter) {
    if (!this.spacing) return;
    const value = retryAfter?.trim() ?? '';
    const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    const wait = Number.isFinite(delay) ? Math.min(3_600_000, Math.max(500, delay)) : 1500;
    this.#resume = Math.max(this.#resume, performance.now() + wait);
    this.#drain();
  }

  async dispatch(deadline, invoke) {
    if (this.#queue.length >= 64) throw this.busy();
    await new Promise((resolve, reject) => {
      this.#queue.push({ deadline, resolve, reject });
      this.#drain();
    });
    try {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw this.busy();
      return await invoke(remaining);
    } finally {
      this.#active--;
      this.#drain();
    }
  }

  #drain() {
    clearTimeout(this.#timer);
    while (this.#queue.length) {
      const now = performance.now();
      const ready = Math.max(this.#next, this.#resume, now);
      // A retry retains the original deadline, which can precede the head of this FIFO.
      let earliest = Infinity;
      for (let i = this.#queue.length - 1; i >= 0; i--) {
        const job = this.#queue[i];
        if (ready >= job.deadline) {
          this.#queue.splice(i, 1);
          job.reject(this.busy());
        } else {
          earliest = Math.min(earliest, job.deadline);
        }
      }
      if (!this.#queue.length) return;
      if (this.#active >= 4 || ready > now) {
        const wake = this.#active >= 4 ? earliest : ready;
        this.#timer = setTimeout(() => this.#drain(), Math.ceil(wake - now));
        return;
      }
      this.#active++;
      this.#next = now + this.spacing;
      this.#queue.shift().resolve();
    }
  }
}
