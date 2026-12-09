/**
 * Tampermonkey / Violentmonkey Wrapper: provides storage, cached HTTP fetches, CSS injection, and WebSocket hook.
 */

import overlayCss from "../design/overlay.css";

const CACHE_PREFIX = "ps_fmt_cache_";
const SETTINGS_KEY = "ps_assistant_settings";
const MAX_CACHED_FORMATS = 3;
const CACHE_TTL_MS = 1000 * 60 * 60 * 12;

function injectStyles(cssText) {
  if (typeof GM_addStyle === "function") {
    GM_addStyle(cssText);
    return;
  }
  const attach = () => {
    const style = document.createElement("style");
    style.textContent = cssText;
    (document.head || document.documentElement)?.appendChild(style);
  };
  if (document.head || document.documentElement) attach();
  else document.addEventListener("DOMContentLoaded", attach, { once: true });
}

function installPageWsHook() {
  const pageWin = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
  if (pageWin.__psBattleAssistantWsHooked) return;

  // Inject into the page's MAIN world first so Chrome MV3 USER_SCRIPT isolation cannot block WebSocket wrapping.
  const hookCode = typeof __PS_BA_PAGE_HOOK__ === "string" ? __PS_BA_PAGE_HOOK__ : "";
  const container = document.head || document.documentElement;
  if (hookCode && container) {
    try {
      const script = document.createElement("script");
      script.textContent = hookCode;
      container.appendChild(script);
      script.remove();
    } catch {
      // Fall back to unsafeWindow hook below if CSP blocks inline scripts.
    }
  }

  if (pageWin.__psBattleAssistantWsHooked) return;
  pageWin.__psBattleAssistantWsHooked = true;

  const OrigWebSocket = pageWin.WebSocket;
  if (!OrigWebSocket) return;

  let contentReady = false;
  const pendingFrames = [];

  window.addEventListener("message", (event) => {
    if (event.data?.source !== "ps-assistant-ready") return;
    if (event.source !== window && event.origin !== window.location.origin) return;
    if (contentReady) return;
    contentReady = true;
    while (pendingFrames.length) {
      window.postMessage({ source: "ps-assistant-ws", payload: pendingFrames.shift() }, "*");
    }
  });

  function emitPayload(payload) {
    if (contentReady) {
      window.postMessage({ source: "ps-assistant-ws", payload }, "*");
    } else {
      const shouldWake = !pendingFrames.length;
      pendingFrames.push(payload);
      if (pendingFrames.length > 250) pendingFrames.shift();
      if (shouldWake) {
        window.postMessage({ source: "ps-assistant-wake" }, "*");
      }
    }
  }

  function HookedWebSocket(url, protocols) {
    const ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string" && event.data.includes(">battle-")) emitPayload(event.data);
    });
    return ws;
  }

  HookedWebSocket.prototype = OrigWebSocket.prototype;
  Object.setPrototypeOf(HookedWebSocket, OrigWebSocket);
  pageWin.WebSocket = HookedWebSocket;
}

const gmGet = (key) => (typeof GM_getValue === "function" ? GM_getValue(key) : undefined);
const gmSet = (key, val) => {
  if (typeof GM_setValue === "function") GM_setValue(key, val);
};
const gmDelete = (key) => {
  if (typeof GM_deleteValue === "function") GM_deleteValue(key);
};
const gmList = () => (typeof GM_listValues === "function" ? GM_listValues() : []);

const changeListeners = new Set();

function gmRequestJson(url) {
  if (typeof GM_xmlhttpRequest !== "function") {
    return fetch(url).then(async (res) => (res.ok ? { ok: true, status: res.status, data: await res.json() } : { ok: false, status: res.status }));
  }
  return new Promise((resolve) => {
    GM_xmlhttpRequest({
      method: "GET",
      url,
      responseType: "text",
      onload: (res) => {
        if (res.status < 200 || res.status >= 300) {
          resolve({ ok: false, status: res.status });
          return;
        }
        try {
          resolve({ ok: true, status: res.status, data: JSON.parse(res.responseText) });
        } catch {
          resolve({ ok: false, status: res.status });
        }
      },
      onerror: () => resolve({ ok: false, status: 0 }),
      ontimeout: () => resolve({ ok: false, status: 0 }),
    });
  });
}

async function handleFetchUrl(url) {
  const isLocal = url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1");
  if (!isLocal) {
    const cached = gmGet(`${CACHE_PREFIX}${url}`);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return { ok: true, status: 200, data: cached.data };
    }
  }

  try {
    const resp = await gmRequestJson(url);
    if (!resp.ok) return resp;
    if (!isLocal) {
      const cacheKeys = gmList().filter((k) => k.startsWith(CACHE_PREFIX));
      if (cacheKeys.length >= MAX_CACHED_FORMATS) {
        cacheKeys.sort((a, b) => (gmGet(a)?.fetchedAt ?? 0) - (gmGet(b)?.fetchedAt ?? 0));
        for (const k of cacheKeys.slice(0, cacheKeys.length - MAX_CACHED_FORMATS + 1)) gmDelete(k);
      }
      gmSet(`${CACHE_PREFIX}${url}`, { url, fetchedAt: Date.now(), data: resp.data });
    }
    return resp;
  } catch {
    return { ok: false, status: 0 };
  }
}

function clearCache() {
  const keys = gmList().filter((k) => k.startsWith(CACHE_PREFIX));
  for (const k of keys) gmDelete(k);
  return keys.length;
}

installPageWsHook();

let assistantBooted = false;
function bootAssistantIfReady() {
  if (assistantBooted || typeof globalThis.__psBaBoot !== "function") return;
  assistantBooted = true;
  injectStyles(overlayCss);
  globalThis.__psBaBoot();
}

window.addEventListener("message", (event) => {
  if (event.data?.source !== "ps-assistant-wake") return;
  if (
    event.source !== window &&
    (typeof unsafeWindow === "undefined" || event.source !== unsafeWindow) &&
    event.origin !== location.origin
  ) {
    return;
  }
  bootAssistantIfReady();
});

const isLocalSim = location.hostname === "localhost" || location.hostname === "127.0.0.1";
if (isLocalSim) {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bootAssistantIfReady, { once: true });
  else bootAssistantIfReady();
}

globalThis.__psAssistantApi = {
  runtime: {
    getURL: () => "",
    sendMessage: async (message) => {
      if (message?.type === "FETCH_URL") return handleFetchUrl(message.url);
      if (message?.type === "CLEAR_CACHE") return { ok: true, cleared: clearCache() };
      return null;
    },
  },
  storage: {
    local: {
      get: async (keys) => {
        if (keys === null || keys === undefined) {
          const out = {};
          for (const k of gmList()) out[k] = gmGet(k);
          return out;
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) {
          const v = gmGet(k);
          if (v !== undefined) out[k] = v;
        }
        return out;
      },
      set: async (items) => {
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: gmGet(k), newValue: v };
          gmSet(k, v);
        }
        for (const fn of changeListeners) fn(changes, "local");
      },
      remove: async (keys) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) gmDelete(k);
      },
    },
    onChanged: {
      addListener: (fn) => changeListeners.add(fn),
    },
  },
};

if (typeof GM_registerMenuCommand === "function") {
  GM_registerMenuCommand("Set Custom Sets URL", async () => {
    const cur = gmGet(SETTINGS_KEY) ?? {};
    const next = window.prompt("Custom Sets Base URL (leave empty for default https://data.pkmn.cc):", cur.customSetsBaseUrl ?? "");
    if (next === null) return;
    await globalThis.__psAssistantApi.storage.local.set({ [SETTINGS_KEY]: { ...cur, customSetsBaseUrl: next.trim() } });
  });
  GM_registerMenuCommand("Clear Cached Sets", () => {
    const cleared = clearCache();
    window.alert(`Cleared ${cleared} cached format(s).`);
  });
}
