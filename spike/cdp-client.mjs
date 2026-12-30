// Minimal zero-dependency Chrome DevTools Protocol client.
// Requires Node >= 22 (global WebSocket + fetch). No external packages.

export class CdpClient {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Map();
  #closed = false;

  static async connect(webSocketDebuggerUrl, { timeoutMs = 5000 } = {}) {
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`连接 CDP WebSocket 超时 (${timeoutMs}ms): ${webSocketDebuggerUrl}`));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`连接 CDP WebSocket 失败: ${webSocketDebuggerUrl}`));
      }, { once: true });
    });
    return new CdpClient(ws);
  }

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener('message', (event) => this.#onMessage(event.data));
    ws.addEventListener('close', () => this.#onClose());
  }

  get closed() {
    return this.#closed;
  }

  send(method, params = {}) {
    if (this.#closed) {
      return Promise.reject(new Error('CDP 连接已关闭'));
    }
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      this.#pending.set(id, { resolve, reject, method });
      try {
        this.#ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, handler) {
    if (!this.#listeners.has(method)) {
      this.#listeners.set(method, new Set());
    }
    this.#listeners.get(method).add(handler);
    return () => this.#listeners.get(method)?.delete(handler);
  }

  waitForEvent(method, { timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      const off = this.on(method, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
      const timer = setTimeout(() => {
        off();
        reject(new Error(`等待 CDP 事件超时 (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
    });
  }

  close() {
    if (this.#closed) return;
    try {
      this.#ws.close();
    } catch {
      // ignore close errors; state is marked closed below
    }
    this.#onClose();
  }

  #onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(`${entry.method}: ${msg.error.message}`);
        err.cdpCode = msg.error.code;
        err.cdpData = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (typeof msg.method === 'string') {
      const handlers = this.#listeners.get(msg.method);
      if (!handlers) return;
      for (const handler of [...handlers]) {
        try {
          handler(msg.params ?? {});
        } catch {
          // listener errors must not break the message loop
        }
      }
    }
  }

  #onClose() {
    if (this.#closed) return;
    this.#closed = true;
    for (const [, entry] of this.#pending) {
      entry.reject(new Error('CDP 连接已关闭'));
    }
    this.#pending.clear();
  }
}
