// Demo 用的回环探测服务（复用 spike 的实现，只监听 127.0.0.1）。
// 用法: node demo/local-service.mjs [--port 23101]
// 给 demo/plugins/service-ping 插件当真实的探测目标。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LOCAL_PORT, startLocalService } from '../spike/local-service.mjs';

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  const argv = process.argv.slice(2);
  let port = DEFAULT_LOCAL_PORT;
  const i = argv.indexOf('--port');
  if (i !== -1) port = Number(argv[i + 1]);
  try {
    const { url } = await startLocalService({ port, log: (line) => console.log(line) });
    console.log(`探测地址: ${url}；Ctrl+C 退出`);
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
  } catch (err) {
    console.error(`启动本地探测服务失败: ${err.message}`);
    process.exitCode = 1;
  }
}
