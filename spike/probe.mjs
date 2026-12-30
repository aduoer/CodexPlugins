// Local-service HTTP availability probe (runs in Node, not in the page).
// The Codex page CSP blocks in-page fetches to localhost (see docs/feasibility.md),
// so the supervisor probes locals services from Node and pushes results into the panel.

const DEFAULT_TIMEOUT_MS = 1500;
const MAX_EXCERPT_CHARS = 120;

export async function probeTargets(urls, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const results = await Promise.all(urls.map((url) => probeHttp(url, { timeoutMs })));
  return { at: Date.now(), results };
}

export async function probeHttp(url, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const checkedAt = new Date().toISOString();
  const started = performance.now();
  try {
    const res = await fetch(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.round(performance.now() - started);
    let bodyText = '';
    try {
      bodyText = await res.text();
    } catch {
      // body reading is best-effort; status is already known
    }
    return {
      url,
      reachable: true,
      ok: res.ok,
      status: res.status,
      latencyMs,
      checkedAt,
      detail: summarizeBody(res.headers.get('content-type') || '', bodyText),
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    return {
      url,
      reachable: false,
      ok: false,
      status: 0,
      latencyMs,
      checkedAt,
      error: describeFetchError(err),
    };
  }
}

function summarizeBody(contentType, bodyText) {
  const text = bodyText.trim();
  if (contentType.includes('json') || text.startsWith('{') || text.startsWith('[')) {
    try {
      const data = JSON.parse(text);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const parts = [];
        for (const key of ['status', 'version', 'name']) {
          if (data[key] !== undefined) parts.push(`${key}=${String(data[key])}`);
        }
        if (parts.length > 0) return parts.join(' ');
      }
      return `json ${text.length}B`;
    } catch {
      // fall through to plain-text summary
    }
  }
  if (contentType.includes('html')) return `html ${text.length}B`;
  if (contentType) {
    const mime = contentType.split(';')[0].trim();
    return `${mime} ${text.length}B`;
  }
  return text ? excerpt(text) : `empty ${text.length}B`;
}

function excerpt(text) {
  return text.length > MAX_EXCERPT_CHARS ? `${text.slice(0, MAX_EXCERPT_CHARS)}…` : text;
}

function describeFetchError(err) {
  const cause = err?.cause;
  if (cause?.code) return String(cause.code);
  if (err?.name === 'TimeoutError') return 'TIMEOUT';
  const msg = String(err?.message || err || 'unknown error');
  return msg.length > MAX_EXCERPT_CHARS ? `${msg.slice(0, MAX_EXCERPT_CHARS)}…` : msg;
}
