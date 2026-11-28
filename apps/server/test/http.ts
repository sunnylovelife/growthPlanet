// 测试用的 fetch 替身。
//
// 为什么需要它：这台开发机 `ulimit -v` 是 4GB 硬限制，Node 里实例化任何 WebAssembly
// 都会 OOM——内置 fetch 走的 undici 会在第一次调用时加载 llhttp 的 wasm，直接抛
// `RangeError: WebAssembly.instantiate(): Out of memory`。
// 换成 node:http 手搓一个够用的 fetch，测试就不必依赖这个环境能力。
//
// 只实现测试真正用到的那一小块：url / method / headers / body（字符串），
// 响应侧 status / headers.get / headers.getSetCookie / text / json / arrayBuffer。

import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders } from "node:http";

class ShimHeaders {
  private store = new Map<string, string[]>();

  constructor(raw: IncomingHttpHeaders) {
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined) continue;
      this.store.set(key.toLowerCase(), Array.isArray(value) ? value.map(String) : [String(value)]);
    }
  }

  get(name: string): string | null {
    const values = this.store.get(name.toLowerCase());
    return values ? values.join(", ") : null;
  }

  getSetCookie(): string[] {
    return this.store.get("set-cookie") ?? [];
  }

  has(name: string): boolean {
    return this.store.has(name.toLowerCase());
  }

  forEach(callback: (value: string, key: string) => void) {
    for (const [key, values] of this.store) callback(values.join(", "), key);
  }
}

export class ShimResponse {
  readonly status: number;
  readonly headers: ShimHeaders;
  private body: Buffer;

  constructor(status: number, headers: IncomingHttpHeaders, body: Buffer) {
    this.status = status;
    this.headers = new ShimHeaders(headers);
    this.body = body;
  }

  get ok() {
    return this.status >= 200 && this.status < 300;
  }

  async text(): Promise<string> {
    return this.body.toString("utf8");
  }

  async json(): Promise<unknown> {
    return JSON.parse(this.body.toString("utf8"));
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    return this.body.buffer.slice(this.body.byteOffset, this.body.byteOffset + this.body.byteLength) as ArrayBuffer;
  }
}

export interface ShimInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export function shimFetch(input: string | URL, init: ShimInit = {}): Promise<ShimResponse> {
  return new Promise<ShimResponse>((resolve, reject) => {
    const url = new URL(String(input));
    let settled = false;

    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path: `${url.pathname}${url.search}`,
        method: init.method ?? "GET",
        headers: init.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        let done = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve(new ShimResponse(res.statusCode ?? 0, res.headers, Buffer.concat(chunks)));
        };
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => { done = true; finish(); });
        // 服务端提前掐断（413 之后不再读 body 之类）时也要给出响应，不能挂着
        res.on("close", () => { if (!done) finish(); });
        res.on("error", () => { if (!done) finish(); });
      },
    );

    req.on("error", (err: NodeJS.ErrnoException) => {
      // 服务端拒绝读 body 导致的 EPIPE/ECONNRESET 属于正常场景，等 response 回调处理
      if (err.code === "EPIPE" || err.code === "ECONNRESET") return;
      if (settled) return;
      settled = true;
      reject(err);
    });

    if (init.body) {
      // 服务端可能在我们写完前就回 413 并断开，写入错误交给上面的 error 处理
      req.write(init.body);
    }
    req.end();
  });
}

/** 换掉全局 fetch。测试文件顶部调用一次即可。 */
export function installFetchShim() {
  const target = globalThis as { fetch?: unknown; __gpFetchShim?: boolean };
  if (target.__gpFetchShim) return;
  target.__gpFetchShim = true;
  target.fetch = shimFetch as unknown as typeof fetch;
}
