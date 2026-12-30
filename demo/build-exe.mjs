#!/usr/bin/env node
// 打包 CDP 注入器为单文件可执行程序：node demo/build-exe.mjs [--outfile demo/dist/CodexPlugins.exe] [--plugins demo/plugins] [--bun <cmd>]
// 原理：
//   1) 生成 demo/dist/entry.mjs：把 host.js 与全部插件（manifest + panel.js）以
//      globalThis.__CODEX_PLUGINS_EMBEDDED__ 内嵌，再 import demo/codex-panel.mjs 并调用 runCli()。
//   2) 用 bun build --compile 把 entry.mjs 连同依赖（spike/*）编译成单文件 EXE。
//      PATH 里没有 bun 时自动通过 npx --yes bun@1.5.0 临时获取（不改全局配置）。
// EXE 无需仓库文件即可运行，参数与 node demo/codex-panel.mjs 完全一致（--attach/--once/--no-restart/...）。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const DEFAULT_OUTFILE = path.join(HERE, 'dist', 'CodexPlugins.exe');
const DEFAULT_PLUGINS = path.join(HERE, 'plugins');
const BUN_VERSION = '1.5.0';

const HELP = `用法: node demo/build-exe.mjs [选项]

选项:
  --outfile <path>   输出 EXE 路径（默认 demo/dist/CodexPlugins.exe）
  --plugins <dir>    打包进 EXE 的插件目录（默认 demo/plugins）
  --bun <cmd>        指定 bun 可执行文件（默认先在 PATH 找 bun，否则 npx --yes bun@${BUN_VERSION}）
  --keep-entry       保留 demo/dist/entry.mjs 方便排查
  -h, --help         显示帮助
`;

function parseArgs(argv) {
  const opts = { outfile: DEFAULT_OUTFILE, pluginsDir: DEFAULT_PLUGINS, bun: null, keepEntry: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--keep-entry') opts.keepEntry = true;
    else if (arg === '--outfile' || arg === '--plugins' || arg === '--bun') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 需要一个值`);
      if (arg === '--outfile') opts.outfile = path.resolve(val);
      else if (arg === '--plugins') opts.pluginsDir = path.resolve(val);
      else opts.bun = val;
    } else {
      throw new Error(`未知选项: ${arg}（用 --help 查看用法）`);
    }
  }
  return opts;
}

function readText(file) {
  return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

function buildEmbeddedResources(pluginsDir) {
  const hostPath = path.join(HERE, 'host.js');
  if (!existsSync(hostPath)) throw new Error(`找不到 host.js: ${hostPath}`);
  if (!existsSync(pluginsDir)) throw new Error(`找不到插件目录: ${pluginsDir}`);
  const dirs = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  const plugins = [];
  for (const name of dirs) {
    const dir = path.join(pluginsDir, name);
    const manifestPath = path.join(dir, 'plugin.json');
    if (!existsSync(manifestPath)) continue;
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      throw new Error(`${manifestPath}: JSON 解析失败: ${err.message}`);
    }
    const entry = typeof manifest.entry === 'string' && manifest.entry ? manifest.entry : 'panel.js';
    const entryPath = path.join(dir, entry);
    if (!existsSync(entryPath)) throw new Error(`${manifestPath}: 找不到入口文件 ${entry}`);
    plugins.push({ name, manifest, source: readText(entryPath) });
  }
  if (plugins.length === 0) throw new Error(`插件目录没有插件: ${pluginsDir}`);
  return { hostSource: readText(hostPath), plugins };
}

function buildEntrySource(embedded, entryPath) {
  const json = JSON.stringify(embedded).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const rel = path.relative(path.dirname(entryPath), path.join(HERE, 'codex-panel.mjs')).replace(/\\/g, '/');
  return `// 由 demo/build-exe.mjs 生成，勿手改。
globalThis.__CODEX_PLUGINS_EMBEDDED__ = ${json};
import { runCli } from '${rel.startsWith('.') ? rel : './' + rel}';
runCli().then(
  (code) => { process.exitCode = code; },
  (err) => { console.error('未捕获错误: ' + (err && err.stack ? err.stack : err)); process.exitCode = 1; }
);
`;
}

function findBun(explicit) {
  if (explicit) {
    const r = spawnSync(explicit, ['--version'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`指定的 bun 不可用: ${explicit} (${(r.stderr || r.error?.message || '').trim()})`);
    return { cmd: explicit, args: [], version: (r.stdout || '').trim() };
  }
  const local = spawnSync('bun', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' });
  if (local.status === 0) return { cmd: 'bun', args: [], version: (local.stdout || '').trim() };
  const npx = spawnSync('npx', ['--yes', `bun@${BUN_VERSION}`, '--version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 180000,
  });
  if (npx.status === 0) {
    return { cmd: 'npx', args: ['--yes', `bun@${BUN_VERSION}`], version: (npx.stdout || '').trim() };
  }
  throw new Error(
    '找不到 bun，且 npx --yes bun@' + BUN_VERSION + ' 获取失败：' + (npx.stderr || npx.error?.message || '').trim()
  );
}

function runBuild(opts) {
  const embedded = buildEmbeddedResources(opts.pluginsDir);
  const distDir = path.dirname(opts.outfile);
  mkdirSync(distDir, { recursive: true });
  const entryPath = path.join(distDir, 'entry.mjs');
  writeFileSync(entryPath, buildEntrySource(embedded, entryPath), 'utf8');
  console.log(`内嵌资源: host.js + ${embedded.plugins.length} 个插件（${embedded.plugins.map((p) => p.name).join(', ')}）`);
  console.log(`entry: ${entryPath}`);

  const bun = findBun(opts.bun);
  console.log(`bun: ${bun.cmd} ${bun.args.join(' ')} (v${bun.version})`);
  const compileArgs = [...bun.args, 'build', '--compile', entryPath, '--outfile', opts.outfile];
  const r = spawnSync(bun.cmd, compileArgs, { cwd: HERE, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) throw new Error(`bun build --compile 失败（exit ${r.status}）`);
  if (!opts.keepEntry) {
    try {
      writeFileSync(entryPath, '// 已编译进 EXE；加 --keep-entry 保留完整内容。\n', 'utf8');
    } catch {
      // best effort
    }
  }
  const size = existsSync(opts.outfile) ? statSync(opts.outfile).size : 0;
  if (!size) throw new Error(`编译完成但找不到产物: ${opts.outfile}`);
  console.log(`产物: ${opts.outfile} (${(size / (1024 * 1024)).toFixed(1)} MB)`);
  console.log('用法: ' + path.basename(opts.outfile) + ' [--attach] [--port 9333] [--once] [--no-restart] [--plugin-dir <dir>]');
  return opts.outfile;
}

export function runBuildExe(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`build-exe: ${err.message}`);
    return 1;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  try {
    runBuild(opts);
    return 0;
  } catch (err) {
    console.error(`build-exe 失败: ${err.message}`);
    return 1;
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) process.exitCode = runBuildExe();
