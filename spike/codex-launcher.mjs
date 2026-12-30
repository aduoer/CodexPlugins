// Launch / attach to Codex Desktop with a remote debugging port.
// Only spawns the installed app executable with a CLI flag; never modifies
// the WindowsApps install directory, asar archives, or user config files.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const CDP_HOST = '127.0.0.1';
export const DEFAULT_CDP_PORT = 9333;

const WINDOWS_APPS_DIR = 'C:\\Program Files\\WindowsApps';
const PACKAGE_PREFIX = 'OpenAI.Codex_';
const APP_EXE_NAMES = ['ChatGPT.exe', 'Codex.exe'];

export function cdpHttpUrl(port, pathname = '/') {
  return `http://${CDP_HOST}:${port}${pathname}`;
}

/** Find the newest installed OpenAI.Codex package and its app executable. */
export function findCodexApp() {
  const packages = listCodexPackages()
    .filter((pkg) => {
      try {
        return statSync(pkg.dir).isDirectory();
      } catch {
        return false;
      }
    })
    .sort((a, b) => compareVersionDesc(a.name, b.name));

  for (const pkg of packages) {
    const appDir = path.join(pkg.dir, 'app');
    for (const exeName of APP_EXE_NAMES) {
      const exePath = path.join(appDir, exeName);
      if (existsSync(exePath)) {
        return { packageDir: pkg.dir, packageName: pkg.name, packageFamilyName: pkg.family, exePath, exeName };
      }
    }
  }
  throw new Error(`在 ${WINDOWS_APPS_DIR} 下未找到 ${PACKAGE_PREFIX}* 安装包`);
}

/**
 * List installed Codex package dirs. WindowsApps is not readable for standard
 * users on this machine (EPERM), so fall back to Get-AppxPackage which works
 * without elevation.
 */
function listCodexPackages() {
  const fromDir = [];
  let dirError = null;
  try {
    for (const name of readdirSync(WINDOWS_APPS_DIR)) {
      if (name.startsWith(PACKAGE_PREFIX)) {
        fromDir.push({ name, dir: path.join(WINDOWS_APPS_DIR, name), family: appUserModelId(name) });
      }
    }
  } catch (err) {
    dirError = err;
  }
  if (fromDir.length > 0) return fromDir;

  const script = [
    "Get-AppxPackage -Name OpenAI.Codex",
    '| Select-Object Name, PackageFamilyName, InstallLocation',
    '| ConvertTo-Json -Compress',
  ].join(' ');
  let out = '';
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    }).trim();
  } catch (err) {
    const reason = dirError ? `${dirError.message}; ` : '';
    throw new Error(`无法读取 WindowsApps 目录且 Get-AppxPackage 失败: ${reason}${err.message}`);
  }
  if (!out) return [];
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .filter((r) => r && r.InstallLocation)
    .map((r) => {
      const dir = String(r.InstallLocation).replace(/[\\/]+$/, '');
      const name = path.basename(dir);
      return { name, dir, family: r.PackageFamilyName ? `${r.PackageFamilyName}!App` : appUserModelId(name) };
    });
}

function compareVersionDesc(a, b) {
  const va = versionOf(a);
  const vb = versionOf(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const diff = (vb[i] ?? 0) - (va[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

function versionOf(packageName) {
  const m = packageName.match(/_(\d+(?:\.\d+)*)_/);
  return m ? m[1].split('.').map(Number) : [];
}

/** True when the CDP HTTP endpoint answers on the given port. */
export async function isCdpReachable(port, { timeoutMs = 1500 } = {}) {
  try {
    const res = await fetch(cdpHttpUrl(port, '/json/version'), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const info = await res.json();
    return info && typeof info === 'object' ? info : null;
  } catch {
    return null;
  }
}

export async function waitForCdp(port, { timeoutMs = 30000, intervalMs = 400 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await isCdpReachable(port);
    if (info) return info;
    await sleep(intervalMs);
  }
  return null;
}

/** List CDP page targets; returns [] when the endpoint is unreachable. */
export async function listPageTargets(port, { timeoutMs = 2000 } = {}) {
  try {
    const res = await fetch(cdpHttpUrl(port, '/json/list'), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list)
      ? list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      : [];
  } catch {
    return [];
  }
}

export async function waitForPageTarget(port, { timeoutMs = 20000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pages = await listPageTargets(port);
    if (pages.length > 0) return pages[0];
    await sleep(intervalMs);
  }
  return null;
}

/** Running desktop-app processes (excludes the bundled resources/codex.exe CLI). */
export function findCodexProcesses() {
  const script = [
    "Get-CimInstance Win32_Process",
    "| Where-Object { $_.Name -eq 'ChatGPT.exe' -or $_.Name -eq 'Codex.exe' }",
    '| Select-Object ProcessId, ParentProcessId, Name, CommandLine',
    '| ConvertTo-Json -Compress',
  ].join(' ');
  let out = '';
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    }).trim();
  } catch (err) {
    throw new Error(`查询 Codex 进程失败: ${err.message}`);
  }
  if (!out) return [];
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .filter((p) => p && p.ProcessId)
    .map((p) => ({
      pid: Number(p.ProcessId),
      parentPid: Number(p.ParentProcessId),
      name: String(p.Name || ''),
      commandLine: String(p.CommandLine || ''),
    }))
    // Only the desktop app's main process: Chromium children carry --type=…,
    // and the bundled CLI (app\resources\codex.exe) is a separate program.
    .filter((p) => !p.commandLine.includes('--type='))
    .filter((p) => p.name === 'ChatGPT.exe' || /\\app\\(ChatGPT|Codex)\.exe/i.test(p.commandLine));
}

function spawnAppWithDebugPort(exePath, port) {
  let spawnError = null;
  let child;
  try {
    child = spawn(exePath, [`--remote-debugging-port=${port}`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.on('error', (err) => {
      spawnError = err;
    });
    child.unref();
  } catch (err) {
    spawnError = err;
  }
  return {
    pid: child?.pid ?? null,
    error: spawnError,
    getError: () => spawnError,
  };
}

/** Derive the AppX AUMID (PackageFamilyName!App) from the package directory name. */
export function appUserModelId(packageName) {
  const parts = String(packageName).split('__');
  const publisherId = parts.length > 1 ? parts[parts.length - 1] : '';
  if (!publisherId) throw new Error(`无法从包名推导 AUMID: ${packageName}`);
  return `OpenAI.Codex_${publisherId}!App`;
}

/**
 * MSIX fallback: activate the packaged app through IApplicationActivationManager
 * with a command-line argument (the anchors doc says direct CreateProcess can
 * fail with "该进程没有程序包标识符"; this path carries package identity).
 */
export function activateViaAppsFolder(packageFamilyOrName, port) {
  const aumid = String(packageFamilyOrName).endsWith('!App')
    ? String(packageFamilyOrName)
    : appUserModelId(packageFamilyOrName);
  const args = `--remote-debugging-port=${port}`;
  const script = `
$src = @"
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IApplicationActivationManager {
  [PreserveSig] int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, [MarshalAs(UnmanagedType.LPWStr)] string arguments, int options, out uint processId);
  [PreserveSig] int ActivateForFile([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, IntPtr itemArray, [MarshalAs(UnmanagedType.LPWStr)] string verb, out uint processId);
  [PreserveSig] int ActivateForProtocol([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, IntPtr itemArray, out uint processId);
}
[ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
public class ApplicationActivationManager {}
public static class CodexActivator {
  public static uint Launch(string aumid, string arguments) {
    var mgr = (IApplicationActivationManager)new ApplicationActivationManager();
    uint pid;
    int hr = mgr.ActivateApplication(aumid, arguments, 0, out pid);
    if (hr < 0) Marshal.ThrowExceptionForHR(hr);
    return pid;
  }
}
"@
Add-Type -TypeDefinition $src -Language CSharp | Out-Null
try {
  $pidOut = [CodexActivator]::Launch('${aumid.replace(/'/g, "''")}', '${args.replace(/'/g, "''")}')
  Write-Output ("PID=" + $pidOut)
} catch {
  Write-Error $_.Exception.Message
  exit 1
}
`;
  let out = '';
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    }).trim();
  } catch (err) {
    throw new Error(`shell:AppsFolder 激活失败: ${String(err.message).split('\n')[0]}`);
  }
  const m = out.match(/PID=(\d+)/);
  return { aumid, pid: m ? Number(m[1]) : null, raw: out };
}

function killPids(pids, log) {
  for (const pid of pids) {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/F', '/T'], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
      log(`已结束进程 PID ${pid}`);
    } catch (err) {
      log(`结束进程 PID ${pid} 失败（可能已退出）: ${String(err.message).split('\n')[0]}`);
    }
  }
}

async function waitForProcessesGone({ timeoutMs = 8000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (findCodexProcesses().length === 0) return true;
    await sleep(intervalMs);
  }
  return findCodexProcesses().length === 0;
}

/**
 * Ensure a Codex Desktop instance is listening on `port`.
 * Policy: if the app is running without the debug port, kill it and restart
 * ONCE with the flag. If that single restart doesn't open the port, fail loudly
 * and never retry.
 */
export async function ensureCodexWithCdp({
  port = DEFAULT_CDP_PORT,
  restartIfRunning = true,
  waitMs = 30000,
  log = () => {},
} = {}) {
  const existing = await isCdpReachable(port);
  if (existing) {
    log(`CDP 端口 ${port} 已可用，直接附着已有 Codex 实例`);
    return { action: 'attached-existing', port, version: existing, restarted: false };
  }

  const app = findCodexApp();
  log(`找到 Codex 安装: ${app.exePath}`);

  const running = findCodexProcesses();
  if (running.length > 0) {
    const pids = running.map((p) => p.pid);
    log(`检测到 Codex 正在运行但未开启调试端口 ${port}（PID: ${pids.join(', ')}）`);
    if (!restartIfRunning) {
      throw new Error(
        `Codex 正在运行但未开启 CDP 端口 ${port}。请关闭 Codex（或确认没有重要任务）后重试，` +
          `或使用 --restart-if-running 让脚本结束进程并只用调试参数重启一次。`
      );
    }
    log('处理方式：结束当前进程，然后仅带 --remote-debugging-port 重启一次；若失败不再重试。');
    killPids(pids, log);
    const gone = await waitForProcessesGone();
    if (!gone) {
      const left = findCodexProcesses().map((p) => p.pid);
      throw new Error(`结束 Codex 进程后仍有残留（PID: ${left.join(', ')}），放弃重启（不重试）。`);
    }
  } else {
    log('Codex 未运行，使用调试参数启动');
  }

  const direct = spawnAppWithDebugPort(app.exePath, port);
  log(`已尝试直接启动: "${app.exePath}" --remote-debugging-port=${port} (PID ${direct.pid ?? '无'})`);

  // Give the direct spawn a short grace period. If it failed outright (spawn
  // error, or no main process carrying the flag appears), use the MSIX
  // shell:AppsFolder activation route once as the alternate launch method.
  const directAlive = await waitForFlaggedProcess(port, {
    timeoutMs: Math.min(8000, waitMs),
    intervalMs: 300,
    getError: direct.getError,
  });
  let launchMethod = 'direct-spawn';
  let childPid = direct.pid;
  if (!directAlive) {
    const err = direct.getError();
    const reason = err ? `spawn 错误: ${err.code || err.message}` : '未出现带调试端口参数的主进程';
    log(`直接启动未生效（${reason}），改用 shell:AppsFolder 激活再尝试一次`);
    const act = activateViaAppsFolder(app.packageFamilyName || app.packageName, port);
    launchMethod = 'apps-folder';
    childPid = act.pid;
    log(`已通过 shell:AppsFolder 激活: ${act.aumid} --remote-debugging-port=${port} (PID ${act.pid ?? '未知'})`);
  }

  const version = await waitForCdp(port, { timeoutMs: waitMs });
  if (!version) {
    throw new Error(
      `启动后 ${waitMs}ms 内 CDP 端口 ${port} 未就绪（启动方式: ${launchMethod}）。按约定只尝试一次，不重试；` +
        `请检查 Codex 是否被安全软件拦截或启动失败。`
    );
  }
  log(`CDP 已就绪: ${version.Browser ?? 'unknown browser'}（启动方式: ${launchMethod}）`);
  return {
    action: running.length > 0 ? 'restarted-once' : 'launched',
    launchMethod,
    port,
    version,
    restarted: running.length > 0,
    pid: childPid,
  };
}

async function waitForFlaggedProcess(port, { timeoutMs, intervalMs, getError }) {
  const flag = `--remote-debugging-port=${port}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getError()) return false;
    try {
      if (findCodexProcesses().some((p) => p.commandLine.includes(flag))) return true;
    } catch {
      // Keep waiting; a failing PowerShell query shouldn't flip the decision.
    }
    await sleep(intervalMs);
  }
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
