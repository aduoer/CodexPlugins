// Small shared helpers for the CDP spike scripts.

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function evaluate(client, expression, { awaitPromise = true } = {}) {
  const res = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'unknown exception';
    throw new Error(`页面脚本执行异常: ${desc}`);
  }
  return res.result ? res.result.value : undefined;
}

export async function waitFor(fn, { timeoutMs = 3000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  if (lastError) throw lastError;
  return null;
}

export async function getPanelState(client) {
  return evaluate(
    client,
    'window.__codexSpikePanel ? window.__codexSpikePanel.getState() : null'
  );
}

export function safeJson(value) {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function formatProbeSummary(payload) {
  if (!payload || !Array.isArray(payload.results)) return '无探测结果';
  return payload.results
    .map((r) => {
      if (r.reachable && r.ok) {
        return `${r.url} -> HTTP ${r.status} (${r.latencyMs}ms, ${r.detail || ''})`;
      }
      if (r.reachable) return `${r.url} -> HTTP ${r.status} (${r.latencyMs}ms)`;
      return `${r.url} -> 不可达 (${r.error || 'unknown'})`;
    })
    .join(' | ');
}
