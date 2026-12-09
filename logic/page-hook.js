/**
 * Flow Step 1/5 — Showdown Page Hook (`page-hook.js`)
 * Spies on Showdown's WebSocket for battle frames and reads format-legal moves/abilities from Showdown's Dex.
 */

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

  function getFormatDexAndInfo(rawFormatId) {
    const fmtId = toId(rawFormatId);
    let dex = window.Dex;
    try {
      if (rawFormatId && typeof window.Dex?.forFormat === "function") dex = window.Dex.forFormat(rawFormatId);
    } catch {
      dex = window.Dex;
    }
    const fmt = (() => {
      try {
        return rawFormatId ? (dex?.formats?.get?.(rawFormatId) ?? window.Dex?.formats?.get?.(rawFormatId) ?? window.BattleFormats?.[fmtId]) : null;
      } catch {
        return null;
      }
    })();
    const banlist = new Set((fmt?.banlist ?? []).map(toId));
    const ruleset = new Set((fmt?.ruleset ?? []).map(toId));
    const genMatch = fmtId.match(/^gen(\d+)/);
    const genNum = dex?.gen || (genMatch ? Number(genMatch[1]) : 9);
    const isNatDex = /nationaldex|natdex/i.test(fmtId) || ruleset.has("standardnatdex");
    const isHackmons = /hackmon/i.test(fmtId) || banlist.has("obtainablemoves");
    const isStabmons = /stabmons/i.test(fmtId);
    const isCap = /\bcap\b|cap$/i.test(fmtId);
    const isLgpe = /letsgo/i.test(fmtId);
    return { fmtId, dex, banlist, genNum, isNatDex, isHackmons, isStabmons, isCap, isLgpe };
  }

  function isMoveAllowedInFormat(dex, mvId, info) {
    if (info.banlist.has(mvId)) return false;
    const mv = dex?.moves?.get?.(mvId) ?? window.BattleMovedex?.[mvId];
    if (!mv) return true;
    if (mv.exists === false || mv.isZ || mv.isMax || mv.name === "(No Move)") return false;
    if (mv.gen && mv.gen > info.genNum) return false;
    if (!info.isCap && mv.isNonstandard === "CAP") return false;
    if (!info.isLgpe && mv.isNonstandard === "LGPE") return false;
    if (mv.isNonstandard === "Custom" || mv.isNonstandard === "Future" || mv.isNonstandard === "Unobtainable") return false;
    if (!info.isNatDex && mv.isNonstandard === "Past") return false;
    return true;
  }

  function getAllFormatLegalMoves(dex, info) {
    const rawList = typeof dex?.moves?.all === "function"
      ? dex.moves.all()
      : Object.entries(window.BattleMovedex ?? {}).map(([id, m]) => ({ ...m, id }));
    const out = [];
    for (const m of rawList) {
      const mvId = toId(m.id ?? m.name);
      if (mvId && isMoveAllowedInFormat(dex, mvId, info)) out.push(mvId);
    }
    return out;
  }

  function lookupSpeciesAbilities(species, formatId) {
    try {
      const clean = String(species ?? "").replace(/-\*$/, "").trim();
      const id = toId(clean);
      if (!id) return [];
      const { dex } = getFormatDexAndInfo(formatId);
      const raw = dex?.species?.get?.(clean)?.abilities ?? window.BattlePokedex?.[id]?.abilities;
      if (!raw || typeof raw !== "object") return [];
      return Array.from(new Set(Object.values(raw).filter((v) => typeof v === "string" && v)));
    } catch {
      return [];
    }
  }

  function lookupSpeciesLearnset(species, formatId, learnsetsTable) {
    try {
      const info = getFormatDexAndInfo(formatId);
      const dex = info.dex;
      if (info.isHackmons) {
        const allMoves = getAllFormatLegalMoves(dex, info);
        return { moves: allMoves, unrestricted: true };
      }

      const table = learnsetsTable || window.BattleLearnsets || cachedLearnsets;
      const clean = String(species ?? "").replace(/-\*$/, "").trim();
      const startId = toId(clean);
      if (!startId) return { moves: [], unrestricted: false };
      const queue = [startId];
      const visited = new Set();
      const moves = new Set();
      const specTypes = new Set();
      const isModdedDex = dex && dex !== window.Dex;

      while (queue.length) {
        const cur = queue.shift();
        if (!cur || visited.has(cur)) continue;
        visited.add(cur);

        const dexLs = typeof dex?.species?.getLearnsetData === "function" ? dex.species.getLearnsetData(cur)?.learnset : undefined;
        const ls = isModdedDex ? (dexLs ?? table?.[cur]?.learnset) : (table?.[cur]?.learnset ?? dexLs);
        if (ls && typeof ls === "object") {
          for (const [mvId, sources] of Object.entries(ls)) {
            if (!isMoveAllowedInFormat(dex, mvId, info)) continue;
            if (Array.isArray(sources) && sources.length) {
              const genMatchOk = sources.some((code) => {
                const m = String(code).match(/^(\d+)/);
                if (!m) return true;
                const srcGen = Number(m[1]);
                return info.isNatDex || info.genNum < 9 ? srcGen <= info.genNum : srcGen === info.genNum;
              });
              if (!genMatchOk) continue;
            }
            moves.add(mvId);
          }
        }

        const spec = dex?.species?.get?.(cur) ?? window.BattlePokedex?.[cur];
        for (const t of spec?.types ?? []) specTypes.add(t);
        if (spec?.changesFrom) queue.push(toId(spec.changesFrom));
        if (spec?.prevo) queue.push(toId(spec.prevo));
      }

      if (info.isStabmons && specTypes.size) {
        for (const mvId of getAllFormatLegalMoves(dex, info)) {
          const mv = dex?.moves?.get?.(mvId) ?? window.BattleMovedex?.[mvId];
          if (mv?.type && specTypes.has(mv.type)) moves.add(mvId);
        }
      }
      return { moves: Array.from(moves), unrestricted: false };
    } catch {
      return { moves: [], unrestricted: false };
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window && event.origin !== window.location.origin) return;
    if (event.data?.source === "ps-assistant-dex-query" && event.data.species) {
      const sp = event.data.species;
      const fmtId = event.data.formatId ?? "";
      const abilities = lookupSpeciesAbilities(sp, fmtId);
      const syncResult = lookupSpeciesLearnset(sp, fmtId);
      if (abilities.length || syncResult.moves.length) {
        window.postMessage(
          {
            source: "ps-assistant-dex-result",
            species: sp,
            formatId: fmtId,
            abilities,
            learnset: syncResult.moves,
            unrestricted: syncResult.unrestricted,
          },
          "*",
        );
      }
      if (!syncResult.moves.length) {
        ensureLearnsets().then((table) => {
          const res = lookupSpeciesLearnset(sp, fmtId, table);
          if (res.moves.length) {
            window.postMessage(
              {
                source: "ps-assistant-dex-result",
                species: sp,
                formatId: fmtId,
                abilities,
                learnset: res.moves,
                unrestricted: res.unrestricted,
              },
              "*",
            );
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
