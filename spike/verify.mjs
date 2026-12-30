// End-to-end verification of the CDP-injected floating panel.
// Produces evidence under spike/evidence/<timestamp>/.

import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { evaluate, getPanelState, safeJson, sleep, waitFor, formatProbeSummary } from './cdp-utils.mjs';
import { probeTargets } from './probe.mjs';

const PANEL_ID = 'codex-spike-panel';

const BEFORE_EXPR = `(() => {
  const el = document.getElementById(${JSON.stringify(PANEL_ID)});
  return {
    title: document.title,
    url: location.href,
    readyState: document.readyState,
    bodyChildren: document.body ? document.body.children.length : -1,
    bodyElementCount: document.body ? document.body.querySelectorAll('*').length : -1,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    dpr: window.devicePixelRatio,
    panelExists: !!el,
    hasPanelApi: typeof window.__codexSpikePanel !== 'undefined'
  };
})()`;

const AFTER_EXPR = `(() => {
  const el = document.getElementById(${JSON.stringify(PANEL_ID)});
  if (!el) {
    return { exists: false, connected: false, bodyHasNode: false, parentTag: null, computedPosition: null, rect: null, shadowRootMode: null };
  }
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return {
    exists: true,
    connected: el.isConnected,
    bodyHasNode: document.body.contains(el),
    parentTag: el.parentNode ? el.parentNode.nodeName : null,
    computedPosition: cs.position,
    rect: {
      x: Math.round(r.x), y: Math.round(r.y),
      width: Math.round(r.width), height: Math.round(r.height),
      right: Math.round(r.right), bottom: Math.round(r.bottom),
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight
    },
    shadowRootMode: el.shadowRoot ? el.shadowRoot.mode : null
  };
})()`;

const BUTTON_EXPR = `(() => {
  const h = document.getElementById(${JSON.stringify(PANEL_ID)});
  const b = h && h.shadowRoot && h.shadowRoot.querySelector('[data-role="probe-btn"]');
  if (!b) return null;
  return { label: b.textContent, disabled: b.disabled };
})()`;

const REMOVE_EXPR = `(() => {
  const el = document.getElementById(${JSON.stringify(PANEL_ID)});
  if (!el) return { removed: false };
  const parentTag = el.parentNode ? el.parentNode.nodeName : null;
  el.remove();
  return { removed: true, parentTag, stillExists: !!document.getElementById(${JSON.stringify(PANEL_ID)}) };
})()`;

function expectedRow(res) {
  if (res.reachable && res.ok) {
    return {
      statusWord: '在线',
      detail: [String(res.status), `${res.latencyMs} ms`, res.detail || ''].filter(Boolean).join(' · '),
    };
  }
  if (res.reachable) {
    return {
      statusWord: `响应 ${res.status}`,
      detail: [`HTTP ${res.status}`, `${res.latencyMs} ms`].join(' · '),
    };
  }
  return { statusWord: '离线', detail: res.error || 'unreachable' };
}

function panelTextMatchesProbe(panelText, payload) {
  const missing = [];
  for (const res of payload.results) {
    const { statusWord, detail } = expectedRow(res);
    if (!panelText.includes(statusWord) || !panelText.includes(detail)) {
      missing.push(`${res.url}: expected "${statusWord}" + "${detail}"`);
    }
  }
  const onlineCount = (panelText.match(/在线/g) || []).length;
  const offlineCount = (panelText.match(/离线/g) || []).length;
  const wantOnline = payload.results.filter((r) => r.reachable && r.ok).length;
  const wantOffline = payload.results.filter((r) => !r.reachable).length;
  return { ok: missing.length === 0 && onlineCount === wantOnline && offlineCount === wantOffline, missing, onlineCount, offlineCount };
}

async function reloadPage(client) {
  const loadEvent = client.waitForEvent('Page.loadEventFired', { timeoutMs: 20000 });
  await client.send('Page.reload', { ignoreCache: false });
  await loadEvent;
}

async function collectRawProbes(urls) {
  const raw = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(1500) });
      const text = await res.text();
      raw.push({
        url,
        status: res.status,
        contentType: res.headers.get('content-type'),
        bodyExcerpt: text.slice(0, 2000),
      });
    } catch (err) {
      raw.push({
        url,
        status: 0,
        error: String(err?.cause?.code || err?.name || err?.message || err),
      });
    }
  }
  return raw;
}

export async function runVerify({ client, opts, injectSource, page, launch, log, logs, evidenceDir }) {
  mkdirSync(evidenceDir, { recursive: true });
  const checks = [];
  const check = (name, pass, detail = '') => {
    const entry = { name, pass: !!pass, detail: String(detail ?? '') };
    checks.push(entry);
    log(`[${entry.pass ? 'PASS' : 'FAIL'}] ${name}${entry.detail ? ' — ' + entry.detail : ''}`);
    return entry.pass;
  };
  const evidence = {
    startedAt: new Date().toISOString(),
    node: process.version,
    pageTarget: { id: page.id, title: page.title, url: page.url, websocket: page.webSocketDebuggerUrl },
    launch,
    probeTargets: opts.probes,
  };

  // 1) Baseline before injection.
  let before = await evaluate(client, BEFORE_EXPR);
  if (before.panelExists || before.hasPanelApi) {
    log('检测到页面已有旧面板/接口，刷新页面取得干净基线');
    await reloadPage(client);
    await sleep(800);
    before = await evaluate(client, BEFORE_EXPR);
    evidence.reloadedForCleanStart = true;
  }
  evidence.before = before;
  log(`注入前: title=${JSON.stringify(before.title)} url=${before.url} readyState=${before.readyState} bodyChildren=${before.bodyChildren} panelExists=${before.panelExists} hasPanelApi=${before.hasPanelApi}`);
  check('注入前页面没有悬浮面板节点', !before.panelExists && !before.hasPanelApi, `panelExists=${before.panelExists}, hasPanelApi=${before.hasPanelApi}`);
  check('页面 DOM 可访问（body 存在）', before.bodyChildren > 0, `bodyChildren=${before.bodyChildren}, readyState=${before.readyState}`);

  // 2) Register auto re-inject script for future documents + inject immediately.
  const addScript = await client.send('Page.addScriptToEvaluateOnNewDocument', { source: injectSource });
  evidence.addScriptIdentifier = addScript.identifier;
  log(`已注册 Page.addScriptToEvaluateOnNewDocument: identifier=${addScript.identifier}`);
  await evaluate(client, injectSource);
  log('已通过 Runtime.evaluate 立即注入面板脚本');

  const mountedState = await waitFor(async () => {
    const s = await getPanelState(client);
    return s && s.mounted ? s : null;
  }, { timeoutMs: 3000, intervalMs: 100 });
  check('注入后悬浮面板已挂载', !!mountedState, mountedState ? `mountCount=${mountedState.mountCount}, observerActive=${mountedState.observerActive}` : '3s 内未挂载');

  const afterDom = await evaluate(client, AFTER_EXPR);
  const stateAfterInject = await getPanelState(client);
  evidence.afterInjectionDom = afterDom;
  evidence.afterInjectionState = stateAfterInject;
  log(`注入后 DOM: exists=${afterDom.exists} connected=${afterDom.connected} bodyHasNode=${afterDom.bodyHasNode} parent=${afterDom.parentTag} position=${afterDom.computedPosition} rect=${JSON.stringify(afterDom.rect)} shadow=${afterDom.shadowRootMode}`);
  check('body 中存在 #codex-spike-panel 悬浮节点', !!(afterDom.exists && afterDom.connected && afterDom.bodyHasNode && afterDom.parentTag === 'BODY'), `parentTag=${afterDom.parentTag}`);
  check('悬浮节点 computed position = fixed', afterDom.computedPosition === 'fixed', `computed=${afterDom.computedPosition}`);
  const rect = afterDom.rect;
  const rightGap = rect ? rect.viewportWidth - rect.right : NaN;
  check('面板位于右上角', !!rect && rect.y <= 80 && rightGap >= 0 && rightGap <= 24, `rect=(x=${rect?.x}, y=${rect?.y}, w=${rect?.width}, h=${rect?.height}), viewport=${rect?.viewportWidth}x${rect?.viewportHeight}, rightGap=${rightGap}`);
  const clockOk = !!stateAfterInject && stateAfterInject.panelText.includes('本地时间') && /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(stateAfterInject.panelText);
  check('面板显示本地时间', clockOk, stateAfterInject ? stateAfterInject.panelText.slice(0, 140) : 'no panel state');
  check('MutationObserver 已激活', !!stateAfterInject && stateAfterInject.observerActive === true, `observerActive=${stateAfterInject?.observerActive}`);

  // 3) Probe local services from Node and push results into the panel.
  const live = await probeTargets(opts.probes);
  evidence.liveProbe = live;
  log(`Node 侧真实探测: ${formatProbeSummary(live)}`);
  await evaluate(client, `window.__codexSpikePanel.updateProbe(${safeJson(live)})`);
  await sleep(120);
  const stateWithProbe = await getPanelState(client);
  evidence.afterProbeState = stateWithProbe;
  log(`面板文本: ${stateWithProbe.panelText}`);
  const match = panelTextMatchesProbe(stateWithProbe.panelText, live);
  check('面板展示的探测数据与 Node 本地服务探测一致', match.ok, match.ok ? `online=${match.onlineCount}, offline=${match.offlineCount}` : `缺失: ${match.missing.join('; ')}`);
  const probesConsistent = !!stateWithProbe.probes && stateWithProbe.probes.at === live.at &&
    stateWithProbe.probes.results.length === live.results.length &&
    stateWithProbe.probes.results.every((r, i) => r.url === live.results[i].url && r.status === live.results[i].status && r.reachable === live.results[i].reachable && r.detail === live.results[i].detail);
  check('面板内部状态与探测 payload 一致', probesConsistent, `panel.at=${stateWithProbe.probes?.at} node.at=${live.at}`);

  // 4) Minimal button.
  const click = await evaluate(client, `(() => {
    const h = document.getElementById(${JSON.stringify(PANEL_ID)});
    const b = h && h.shadowRoot && h.shadowRoot.querySelector('[data-role="probe-btn"]');
    if (!b) return { clicked: false, reason: 'button not found' };
    if (b.disabled) return { clicked: false, reason: 'button disabled' };
    b.click();
    return { clicked: true, labelAfterClick: b.textContent, disabledAfterClick: b.disabled };
  })()`);
  await sleep(60);
  const stateAfterClick = await getPanelState(client);
  const btnPending = await evaluate(client, BUTTON_EXPR);
  evidence.buttonClick = {
    click,
    probeRequestId: stateAfterClick.probeRequestId,
    probeRequestedAt: stateAfterClick.probeRequestedAt,
    buttonAfterClick: btnPending,
  };
  check('点击按钮记录探测请求', !!(click.clicked && stateAfterClick.probeRequestId === 1 && stateAfterClick.probeRequestedAt > 0), `probeRequestId=${stateAfterClick.probeRequestId}, requestedAt=${stateAfterClick.probeRequestedAt}`);
  check('点击后按钮显示探测中', !!(btnPending && btnPending.disabled === true && btnPending.label === '探测中…'), JSON.stringify(btnPending));

  // Simulate what the supervisor loop does when it sees a new request id.
  const tickProbe = await probeTargets(opts.probes);
  await evaluate(client, `window.__codexSpikePanel.updateProbe(${safeJson(tickProbe)})`);
  await sleep(60);
  const stateAfterTick = await getPanelState(client);
  const btnAfterTick = await evaluate(client, BUTTON_EXPR);
  evidence.buttonResponse = { probeAt: tickProbe.at, buttonAfterResponse: btnAfterTick };
  check('探测结果回填后按钮恢复就绪', !!(stateAfterTick.probes && stateAfterTick.probes.at >= stateAfterClick.probeRequestedAt && btnAfterTick && btnAfterTick.disabled === false && btnAfterTick.label === '立即探测'), `probeAt=${tickProbe.at}, requestedAt=${stateAfterClick.probeRequestedAt}, button=${JSON.stringify(btnAfterTick)}`);

  // 5) Simulate React removing the node; MutationObserver must remount it.
  const beforeRemove = await getPanelState(client);
  const removal = await evaluate(client, REMOVE_EXPR);
  await sleep(500);
  const remountDom = await evaluate(client, AFTER_EXPR);
  const stateAfterRemount = await getPanelState(client);
  evidence.remount = {
    removed: removal,
    mountCountBefore: beforeRemove.mountCount,
    mountCountAfter: stateAfterRemount?.mountCount,
    afterDom: remountDom,
    observerActive: stateAfterRemount?.observerActive,
  };
  log(`移除节点: ${JSON.stringify(removal)}; 500ms 后 remount: exists=${remountDom.exists} bodyHasNode=${remountDom.bodyHasNode} mountCount=${beforeRemove.mountCount}->${stateAfterRemount?.mountCount}`);
  check('节点被移除后 MutationObserver 自动重新挂载', !!(removal.removed && removal.stillExists === false && remountDom.exists && remountDom.connected && remountDom.bodyHasNode && stateAfterRemount && stateAfterRemount.mountCount > beforeRemove.mountCount), `mountCount ${beforeRemove.mountCount} -> ${stateAfterRemount?.mountCount}`);

  // 6) Page reload: addScriptToEvaluateOnNewDocument must re-inject automatically.
  const injectedAtBeforeReload = beforeRemove.injectedAt;
  log('执行 Page.reload，等待 Page.loadEventFired …');
  await reloadPage(client);
  await sleep(1200);
  const reloadedState = await waitFor(async () => {
    try {
      const s = await getPanelState(client);
      return s && s.mounted ? s : null;
    } catch {
      return null;
    }
  }, { timeoutMs: 5000, intervalMs: 150 });
  if (reloadedState) {
    const postReloadProbe = await probeTargets(opts.probes);
    await evaluate(client, `window.__codexSpikePanel.updateProbe(${safeJson(postReloadProbe)})`);
    await sleep(120);
    const stateAfterReloadProbe = await getPanelState(client);
    const afterReloadDom = await evaluate(client, AFTER_EXPR);
    evidence.afterReload = {
      injectedAtBefore: injectedAtBeforeReload,
      state: stateAfterReloadProbe,
      dom: afterReloadDom,
      probe: postReloadProbe,
    };
    log(`刷新后: exists=${afterReloadDom.exists} bodyHasNode=${afterReloadDom.bodyHasNode} position=${afterReloadDom.computedPosition} rect=${JSON.stringify(afterReloadDom.rect)} injectedAt=${reloadedState.injectedAt} mountCount=${stateAfterReloadProbe.mountCount} observerActive=${stateAfterReloadProbe.observerActive}`);
    log(`刷新后面板文本: ${stateAfterReloadProbe.panelText}`);
    check('刷新后新文档自动重注入并仍在 body 中', !!(afterReloadDom.exists && afterReloadDom.connected && afterReloadDom.bodyHasNode && stateAfterReloadProbe.mounted), `injectedAt ${injectedAtBeforeReload} -> ${reloadedState.injectedAt}`);
    check('刷新后 injectedAt 更新（确为新文档脚本注入）', reloadedState.injectedAt > injectedAtBeforeReload, `${injectedAtBeforeReload} < ${reloadedState.injectedAt}`);
    check('刷新后面板仍在右上角且 position:fixed', afterReloadDom.computedPosition === 'fixed' && afterReloadDom.rect && afterReloadDom.rect.y <= 80 && Math.abs((afterReloadDom.rect.viewportWidth - afterReloadDom.rect.right) - 12) <= 3, JSON.stringify(afterReloadDom.rect));
    const reloadMatch = panelTextMatchesProbe(stateAfterReloadProbe.panelText, postReloadProbe);
    check('刷新后面板仍展示本地服务探测数据', reloadMatch.ok, reloadMatch.ok ? `online=${reloadMatch.onlineCount}, offline=${reloadMatch.offlineCount}` : `缺失: ${reloadMatch.missing.join('; ')}`);
    check('刷新后 MutationObserver 仍激活', stateAfterReloadProbe.observerActive === true, `observerActive=${stateAfterReloadProbe.observerActive}`);
  } else {
    evidence.afterReload = null;
    check('刷新后新文档自动重注入并仍在 body 中', false, '刷新后 5s 内未看到面板挂载');
  }

  // 7) Screenshot evidence (page is currently the reloaded document with the panel).
  try {
    const shot = await client.send('Page.captureScreenshot', { format: 'png' });
    const screenshotPath = path.join(evidenceDir, 'screenshot.png');
    const bytes = Buffer.from(shot.data, 'base64');
    writeFileSync(screenshotPath, bytes);
    evidence.screenshot = { file: 'screenshot.png', bytes: bytes.length };
    log(`截图已保存: ${screenshotPath} (${bytes.length} bytes, stat=${statSync(screenshotPath).size})`);
  } catch (err) {
    evidence.screenshot = { error: err.message };
    log(`截图失败: ${err.message}`);
  }

  // 8) Raw local-service responses as evidence.
  evidence.rawProbes = await collectRawProbes(opts.probes);
  writeFileSync(path.join(evidenceDir, 'raw-probes.json'), JSON.stringify(evidence.rawProbes, null, 2));

  const failed = checks.filter((c) => !c.pass);
  evidence.checks = checks;
  evidence.finishedAt = new Date().toISOString();
  evidence.result = failed.length === 0 ? 'PASS' : 'FAIL';
  writeFileSync(path.join(evidenceDir, 'evidence.json'), JSON.stringify(evidence, null, 2));
  log(`证据已写入: ${path.join(evidenceDir, 'evidence.json')}`);
  log(`验证结果: ${failed.length === 0 ? 'PASS' : 'FAIL'} (${checks.length - failed.length}/${checks.length})`);
  return { evidenceDir, failedCount: failed.length, total: checks.length };
}
