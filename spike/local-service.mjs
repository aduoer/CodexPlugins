// Tiny loopback-only HTTP service used as a reproducible probe target for the
// floating-panel spike. Usage: node spike/local-service.mjs [--port 23101]
// Listens on 127.0.0.1 only and answers GET /api/health and / with JSON.

import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const DEFAULT_LOCAL_PORT = 23101;

export function startLocalService({ port = DEFAULT_LOCAL_PORT, host = '127.0.0.1', log = () => {} } = {}) {
  const startedAt = Date.now();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    const payload = {
      status: 'ok',
      service: 'codex-plugins-spike-local',
      version: '0.1.0',
      path: url.pathname,
      uptimeMs: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
    };
    const body = JSON.stringify(payload);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(body);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      log(`本地探测服务已启动: http://${host}:${actualPort}/api/health`);
      resolve({ server, port: actualPort, url: `http://${host}:${actualPort}/api/health` });
    });
  });
}

function parsePort(argv) {
  const i = argv.indexOf('--port');
  if (i === -1) return DEFAULT_LOCAL_PORT;
  const n = Number(argv[i + 1]);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error('--port 需要 1..65535 的整数');
  }
  return n;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  try {
    const port = parsePort(process.argv.slice(2));
    const { url } = await startLocalService({ port, log: (line) => console.log(line) });
    console.log(`探测地址: ${url}；Ctrl+C 退出`);
    const stop = () => process.exit(0);
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } catch (err) {
    console.error(`启动本地探测服务失败: ${err.message}`);
    process.exitCode = 1;
  }
}
