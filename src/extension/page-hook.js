(() => {
  if (window.__psBattleAssistantWsHooked) return;
  window.__psBattleAssistantWsHooked = true;

  const OrigWebSocket = window.WebSocket;
  if (!OrigWebSocket) return;

  let contentReady = false;
  const pendingFrames = [];

  const toId = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  let learnsetsPromise = null;
  let cachedLearnsets = null;

  function ensureLearnsets() {
    if (window.BattleLearnsets) return Promise.resolve(window.BattleLearnsets);
    if (cachedLearnsets) return Promise.resolve(cachedLearnsets);
    if (!learnsetsPromise) {
      const origin = location.origin && location.origin !== "null" ? location.origin : "https://play.pokemonshowdown.com";
      learnsetsPromise = fetch(`${origin}/data/learnsets.json`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          cachedLearnsets = data;
          return data;
        })
        .catch(() => null);
    }
    return learnsetsPromise;
  }

  function lookupSpeciesAbilities(species) {
    try {
      const clean = String(species ?? "").replace(/-\*$/, "").trim();
      const id = toId(clean);
      if (!id) return [];
      const raw = window.Dex?.species?.get?.(clean)?.abilities ?? window.BattlePokedex?.[id]?.abilities;
      if (!raw || typeof raw !== "object") return [];
      return Array.from(new Set(Object.values(raw).filter((v) => typeof v === "string" && v)));
    } catch {
      return [];
    }
  }

  function lookupSpeciesLearnset(species, learnsetsTable) {
    try {
      const table = learnsetsTable || window.BattleLearnsets || cachedLearnsets;
      const clean = String(species ?? "").replace(/-\*$/, "").trim();
      const startId = toId(clean);
      if (!startId) return [];
      const queue = [startId];
      const visited = new Set();
      const moves = new Set();

      while (queue.length) {
        const cur = queue.shift();
        if (!cur || visited.has(cur)) continue;
        visited.add(cur);

        const ls = table?.[cur]?.learnset ?? window.Dex?.species?.getLearnsetData?.(cur)?.learnset;
        if (ls && typeof ls === "object") {
          for (const mvId of Object.keys(ls)) moves.add(mvId);
        }

        const spec = window.Dex?.species?.get?.(cur) ?? window.BattlePokedex?.[cur];
        if (spec?.changesFrom) queue.push(toId(spec.changesFrom));
        if (spec?.prevo) queue.push(toId(spec.prevo));
      }
      return Array.from(moves);
    } catch {
      return [];
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window && event.origin !== window.location.origin) return;
    if (event.data?.source === "ps-assistant-dex-query" && event.data.species) {
      const sp = event.data.species;
      const abilities = lookupSpeciesAbilities(sp);
      const syncLearnset = lookupSpeciesLearnset(sp);
      if (abilities.length || syncLearnset.length) {
        window.postMessage({ source: "ps-assistant-dex-result", species: sp, abilities, learnset: syncLearnset }, "*");
      }
      if (!syncLearnset.length) {
        ensureLearnsets().then((table) => {
          const learnset = lookupSpeciesLearnset(sp, table);
          if (learnset.length) {
            window.postMessage({ source: "ps-assistant-dex-result", species: sp, abilities, learnset }, "*");
          }
        });
      }
      return;
    }
    if (event.data?.source !== "ps-assistant-ready") return;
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
      if (typeof event.data === "string" && event.data.includes(">battle-")) {
        emitPayload(event.data);
      }
    });
    return ws;
  }

  HookedWebSocket.prototype = OrigWebSocket.prototype;
  Object.setPrototypeOf(HookedWebSocket, OrigWebSocket);
  window.WebSocket = HookedWebSocket;
})();
