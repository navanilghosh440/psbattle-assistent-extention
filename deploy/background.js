/**
 * Extension background worker: fetches and caches set & usage stats JSON across tabs (12h TTL).
 */

const extApi = globalThis.__psAssistantApi ?? globalThis.browser ?? globalThis.chrome;

const CACHE_PREFIX = "ps_fmt_cache_";
const MAX_CACHED_FORMATS = 3;
const CACHE_TTL_MS = 1000 * 60 * 60 * 12;

async function getFromStorage(key) {
  try {
    const result = await extApi.storage.local.get(key);
    return result[key];
  } catch {
    return undefined;
  }
}

async function saveToStorage(url, data) {
  try {
    const all = await extApi.storage.local.get(null);
    const cacheKeys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
    if (cacheKeys.length >= MAX_CACHED_FORMATS) {
      cacheKeys.sort((a, b) => (all[a]?.fetchedAt ?? 0) - (all[b]?.fetchedAt ?? 0));
      const toRemove = cacheKeys.slice(0, cacheKeys.length - MAX_CACHED_FORMATS + 1);
      if (toRemove.length) await extApi.storage.local.remove(toRemove);
    }
    await extApi.storage.local.set({
      [`${CACHE_PREFIX}${url}`]: { url, fetchedAt: Date.now(), data },
    });
  } catch {
  }
}

async function handleFetchUrl(url) {
  const isLocal = url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1");

  if (!isLocal) {
    const cached = await getFromStorage(`${CACHE_PREFIX}${url}`);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return { ok: true, status: 200, data: cached.data };
    }
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        if (!isLocal) await saveToStorage(url, data);
        return { ok: true, status: res.status, data };
      }
      if (res.status < 500 || isLocal || attempt === 2) return { ok: false, status: res.status };
    } catch {
      if (isLocal || attempt === 2) return { ok: false, status: 0 };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

extApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "FETCH_URL") {
    handleFetchUrl(message.url).then(sendResponse);
    return true;
  }

  if (message.type === "CLEAR_CACHE") {
    extApi.storage.local.get(null).then(async (all) => {
      const keys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
      if (keys.length) await extApi.storage.local.remove(keys);
      sendResponse({ ok: true, cleared: keys.length });
    });
    return true;
  }

  return false;
});
