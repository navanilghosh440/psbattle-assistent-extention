/**
 * Flow Step 5/5 — UI Controller & Overlay Renderer (`app.js`)
 * Ties live protocol messages, set predictions, and damage calcs to the Showdown DOM panel.
 *
 * Sections:
 *   1. Settings, Format Set Provider & State
 *   2. Docking Layout & Window Dragging
 *   3. Button, Picker & Custom EV / Move Actions
 *   4. WebSocket Frame & Showdown Dex Listeners
 *   5. UI Cards, Pickers, Mod Rows & Damage Tables
 *   6. Top-Level Render Loop
 */

import { Generations, NATURES, toID } from "@smogon/calc";
import { calculateMatchups, estimateOpponentSpeed, getAvailableForms, getPokemonSpriteUrl } from "./damage-calc.js";
import { applyProtocolChunk, createInitialBattleState } from "./protocol-parser.js";
import { FormatSetProvider, predictPokemonSets } from "./sets.js";

const extApi = globalThis.__psAssistantApi ?? globalThis.browser ?? globalThis.chrome;

// ============================================================================
// SECTION 1: Settings, Format Set Provider & State
// ============================================================================

const SETTINGS_KEY = "ps_assistant_settings";

const defaultBaseUrl = () =>
  location.hostname === "localhost" || location.hostname === "127.0.0.1"
    ? `${location.origin}/api`
    : "https://data.pkmn.cc";

const escapeHtml = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const pct = (p) => `${Math.round(p * 100)}%`;
const clampEvToRange = (value, min, max) => {
  const parsed = Number(value);
  const parsedMin = Number(min);
  const parsedMax = Number(max);
  const lower = Math.max(0, Math.ceil((Number.isFinite(parsedMin) ? parsedMin : 0) / 4) * 4);
  const upper = Math.min(252, Math.floor((Number.isFinite(parsedMax) ? parsedMax : 252) / 4) * 4);
  const safeValue = Number.isFinite(parsed) ? Math.round(parsed / 4) * 4 : lower;
  return Math.max(lower, Math.min(upper, safeValue));
};

// Inject WebSocket hook fallback for browsers without manifest world: "MAIN".
const hookUrl = extApi.runtime.getURL("page-hook.js");
if (hookUrl) {
  const hookScript = document.createElement("script");
  hookScript.src = hookUrl;
  hookScript.async = false;
  hookScript.onload = () => {
    hookScript.remove();
    window.postMessage({ source: "ps-assistant-ready" }, "*");
  };
  (document.head || document.documentElement)?.appendChild(hookScript);
}

const setProvider = new FormatSetProvider({
  baseUrl: defaultBaseUrl(),
  fetcher: async (url) => {
    const resp = await extApi.runtime.sendMessage({ type: "FETCH_URL", url });
    if (!resp?.ok) return new Response(null, { status: resp?.status ?? 503 });
    return new Response(JSON.stringify(resp.data), { status: 200, headers: { "Content-Type": "application/json" } });
  },
});

const settingsReady = extApi.storage.local
  .get(SETTINGS_KEY)
  .then((res) => {
    const custom = res[SETTINGS_KEY]?.customSetsBaseUrl?.trim();
    if (custom) setProvider.setBaseUrl(custom);
  })
  .catch(() => {});

extApi.storage.onChanged.addListener((changes) => {
  if (!changes[SETTINGS_KEY]) return;
  const next = changes[SETTINGS_KEY].newValue;
  setProvider.setBaseUrl(next?.customSetsBaseUrl?.trim() || defaultBaseUrl());
  render();
});

const battles = new Map();
const roomNotes = new Map(); // Map<roomId, Map<oppKey, NoteState>>
const myFormOverrides = new Map(); // Map<roomId, Map<speciesId, string>>
const failedSprites = new Set();

const emptyStatOverrides = () => ({ atk: undefined, def: undefined, spa: undefined, spd: undefined });
const STAT_MOD_KEYS = [
  { key: "atk", label: "Atk" },
  { key: "def", label: "Def" },
  { key: "spa", label: "SpA" },
  { key: "spd", label: "SpD" },
];
const STAGE_VALUES = [6, 5, 4, 3, 2, 1, 0, -1, -2, -3, -4, -5, -6];

let activeRoomId = null;
let selectedOppKey = null;
let lastActiveOppKey = null;
let selectedMyIdx = null;
let lastActiveMySpecies = null;
let oppTeraOverride = false;
let myTeraOverride = false;
let oppZOverride = false;
let myZOverride = false;
let oppMaxOverride = false;
let myMaxOverride = false;
let weatherOverride = undefined; // undefined = Auto, "" = None, or weather name
let terrainOverride = undefined; // undefined = Auto, "" = None, or terrain name
let myStatOverrides = emptyStatOverrides();
let oppStatOverrides = emptyStatOverrides();
const resetMyPreview = () => {
  myStatOverrides = emptyStatOverrides();
  myTeraOverride = false;
  myZOverride = false;
  myMaxOverride = false;
};
const resetOppPreview = () => {
  oppStatOverrides = emptyStatOverrides();
  oppTeraOverride = false;
  oppZOverride = false;
  oppMaxOverride = false;
  weatherOverride = undefined;
  terrainOverride = undefined;
  lastClearedNotice = "";
};
let showRolls = false;
let collapsed = false;
let autoCollapsedRoom = null;
let lastExpandedRoom = null;
let openPicker = null; // { type: 'item'|'ability'|'tera'|'opp-form'|'my-form'|'move', slotIdx?: number }
let lastClearedNotice = "";
let panelPos = null; // { left, top } once dragged
let panelEl = null;
let roomObserver = null;
let observedRoomEl = null;
let renderScheduled = false;

function scheduleRender() {
  if (typeof requestAnimationFrame !== "function") {
    render();
    return;
  }
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    render();
  });
}

// ============================================================================
// SECTION 2: Docking Layout & Window Dragging
// ============================================================================

let bodyObserver = null;
function ensureBodyObserver() {
  if (bodyObserver || typeof MutationObserver !== "function" || !document.body) return;
  bodyObserver = new MutationObserver(() => {
    if (panelEl) scheduleRender();
  });
  bodyObserver.observe(document.body, { childList: true });
}

function isElementVisible(el) {
  if (!el) return false;
  const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : el.style;
  if (style?.display === "none" || style?.visibility === "hidden") return false;
  const rect = el.getBoundingClientRect?.();
  return Boolean(rect && rect.width > 0 && rect.height > 0);
}

function findShowdownBattleContext() {
  if (typeof document.querySelectorAll !== "function") {
    return { hasBattleRooms: false, visibleRoomEl: null, logEl: null };
  }
  const rooms = Array.from(document.querySelectorAll('[id^="room-battle-"]'));
  if (!rooms.length) {
    const fallbackLog = Array.from(document.querySelectorAll(".battle-log")).find(isElementVisible) ?? null;
    if (!fallbackLog) return { hasBattleRooms: false, visibleRoomEl: null, logEl: null };
    return { hasBattleRooms: true, visibleRoomEl: fallbackLog.parentElement, logEl: fallbackLog };
  }
  const visibleRoomEl = rooms.find(isElementVisible) ?? null;
  if (!visibleRoomEl) {
    return { hasBattleRooms: true, visibleRoomEl: null, logEl: null };
  }
  return {
    hasBattleRooms: true,
    visibleRoomEl,
    logEl: visibleRoomEl.querySelector?.(".battle-log") ?? null,
  };
}

function observeVisibleRoom(roomEl) {
  if (typeof MutationObserver !== "function" || roomEl === observedRoomEl) return;
  if (roomObserver) roomObserver.disconnect();
  observedRoomEl = roomEl ?? null;
  if (!roomEl) return;
  roomObserver = new MutationObserver(() => {
    if (panelEl) scheduleRender();
  });
  roomObserver.observe(roomEl, { attributes: true, attributeFilter: ["style", "class"] });
}

const EMPTY_RECT = { left: "", top: "", right: "", bottom: "", width: "", height: "" };

function applyRectStyles(root, rect) {
  for (const [k, v] of Object.entries(rect)) {
    if (root.style[k] !== v) root.style[k] = v;
  }
}

function deleteRoomState(roomId) {
  battles.delete(roomId);
  roomNotes.delete(roomId);
  myFormOverrides.delete(roomId);
}

function getOrCreateMap(store, key) {
  let map = store.get(key);
  if (!map) {
    map = new Map();
    store.set(key, map);
  }
  return map;
}

function syncPanelLayout(root) {
  if (!root) return { canCoverChat: false, standby: true };
  ensureBodyObserver();
  const ctx = findShowdownBattleContext();
  if (ctx.hasBattleRooms && typeof document.getElementById === "function") {
    for (const roomId of Array.from(battles.keys())) {
      if (!document.getElementById(`room-${roomId}`)) deleteRoomState(roomId);
    }
    if (activeRoomId && !battles.has(activeRoomId)) {
      activeRoomId = battles.keys().next().value ?? null;
    }
  }

  if (ctx.visibleRoomEl?.id) {
    const domRoomId = ctx.visibleRoomEl.id.replace(/^room-/, "");
    if (domRoomId && battles.has(domRoomId) && domRoomId !== activeRoomId) {
      activeRoomId = domRoomId;
      selectedOppKey = null;
      selectedMyIdx = null;
      openPicker = null;
    }
    observeVisibleRoom(ctx.visibleRoomEl);
  }

  const isLocalHost = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const inBattle = Boolean(ctx.visibleRoomEl) || (isLocalHost && battles.size > 0);
  if (!inBattle) {
    root.classList.remove("is-docked", "is-collapsed");
    root.classList.add("is-standby");
    applyRectStyles(root, EMPTY_RECT);
    return { canCoverChat: false, standby: true };
  }
  root.classList.remove("is-standby");
  root.classList.toggle("is-collapsed", collapsed);

  const logRect = ctx.logEl?.getBoundingClientRect?.();
  const roomRect = ctx.visibleRoomEl?.getBoundingClientRect?.();
  const canCoverChat = Boolean(logRect && roomRect && logRect.width >= 260 && roomRect.height >= 200);

  if (canCoverChat && !collapsed) {
    root.classList.add("is-docked");
    applyRectStyles(root, {
      left: `${Math.round(logRect.left)}px`,
      top: `${Math.round(Math.min(roomRect.top, logRect.top))}px`,
      width: `${Math.max(300, Math.round(Math.max(roomRect.right, logRect.right) - Math.round(logRect.left)))}px`,
      height: `${Math.max(240, Math.round(Math.max(roomRect.bottom, logRect.bottom) - Math.round(Math.min(roomRect.top, logRect.top))))}px`,
      right: "auto",
      bottom: "auto",
    });
  } else {
    root.classList.remove("is-docked");
    const posRect = panelPos && !collapsed && !canCoverChat
      ? { left: `${panelPos.left}px`, top: `${panelPos.top}px`, right: "auto", bottom: "auto", width: "", height: "" }
      : EMPTY_RECT;
    applyRectStyles(root, posRect);
  }
  return { canCoverChat, standby: false };
}

function hasAnyRoomNotes(roomId) {
  if (!roomId) return false;
  const myForms = myFormOverrides.get(roomId);
  if (myForms && myForms.size > 0) return true;
  const notes = roomNotes.get(roomId);
  if (!notes) return false;
  for (const n of notes.values()) {
    if (n.item !== undefined || n.ability || n.teraType || n.species || n.evs || n.nature || n.pinnedMoves?.length) return true;
  }
  return false;
}

function enableHeaderDrag(panel) {
  let dragging = false;
  let offsetX = 0;
  let offsetY = 0;

  panel.addEventListener("pointerdown", (ev) => {
    if (panel.classList?.contains?.("is-docked")) return;
    const header = ev.target?.closest?.(".ps-ba-header");
    if (!header || ev.target?.closest?.("button")) return;
    const rect = panel.getBoundingClientRect();
    dragging = true;
    offsetX = ev.clientX - rect.left;
    offsetY = ev.clientY - rect.top;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
    panel.style.left = `${rect.left}px`;
    panel.style.top = `${rect.top}px`;
    ev.preventDefault();
  });

  window.addEventListener("pointermove", (ev) => {
    if (!dragging || !panelEl) return;
    const maxLeft = Math.max(0, window.innerWidth - panelEl.offsetWidth);
    const maxTop = Math.max(0, window.innerHeight - 40);
    const left = Math.max(0, Math.min(maxLeft, ev.clientX - offsetX));
    const top = Math.max(0, Math.min(maxTop, ev.clientY - offsetY));
    panelPos = { left, top };
    panelEl.style.left = `${left}px`;
    panelEl.style.top = `${top}px`;
  });

  window.addEventListener("pointerup", () => {
    dragging = false;
  });
}

// ============================================================================
// SECTION 3: Button, Picker & Custom EV / Move Actions
// ============================================================================

const NOTE_FIELD_ACTIONS = {
  "set-note-item": "item",
  "set-note-ability": "ability",
  "set-note-tera": "teraType",
  "set-note-opp-form": "species",
};

function handlePickerAction(action, el) {
  if (!activeRoomId || !battles.has(activeRoomId)) return;

  if (action === "open-picker") {
    const type = el.dataset.picker;
    const slotIdx = el.dataset.slot !== undefined ? Number(el.dataset.slot) : undefined;
    openPicker = openPicker?.type === type && openPicker?.slotIdx === slotIdx ? null : { type, slotIdx };
    return;
  }

  const notesMap = getOrCreateMap(roomNotes, activeRoomId);
  const oppKey = el.dataset.oppKey || selectedOppKey;
  const val = el.dataset.val;
  const noteField = NOTE_FIELD_ACTIONS[action];

  if (noteField && oppKey) {
    const cur = notesMap.get(oppKey) ?? { pinnedMoves: [] };
    if (val === "__auto__") delete cur[noteField];
    else cur[noteField] = val;
    notesMap.set(oppKey, cur);
    openPicker = null;
  } else if (action === "set-note-evs" && oppKey) {
    const cur = notesMap.get(oppKey) ?? { pinnedMoves: [] };
    if (val === "__auto__") {
      delete cur.evs;
      delete cur.nature;
    } else {
      try {
        const parsed = JSON.parse(val);
        if (parsed.evs) {
          const inputs = new Map(
            [...(panelEl?.querySelectorAll?.(".ps-ba-ev-input[data-stat]") ?? [])].map((input) => [
              input.dataset.stat,
              input,
            ]),
          );
          cur.evs = Object.fromEntries(
            Object.entries(parsed.evs)
              .filter(([stat]) => inputs.has(stat))
              .map(([stat, value]) => {
                const input = inputs.get(stat);
                return [stat, clampEvToRange(value, input.min, input.max)];
              }),
          );
        }
        if (parsed.nature) cur.nature = parsed.nature;
      } catch {
        // Ignore malformed preset payload
      }
    }
    notesMap.set(oppKey, cur);
    openPicker = null;
  } else if (action === "set-note-evs-custom" && oppKey) {
    const cur = notesMap.get(oppKey) ?? { pinnedMoves: [] };
    const evs = {};
    for (const input of panelEl?.querySelectorAll?.(".ps-ba-ev-input[data-stat]") ?? []) {
      evs[input.dataset.stat] = clampEvToRange(input.value, input.min, input.max);
    }
    const natureSel = panelEl?.querySelector?.(".ps-ba-nature-select");
    cur.evs = evs;
    if (natureSel?.value) cur.nature = natureSel.value;
    notesMap.set(oppKey, cur);
    openPicker = null;
  } else if (action === "add-note-move" && oppKey) {
    const input = panelEl?.querySelector?.(".ps-ba-move-input");
    const raw = input?.value?.trim() ?? "";
    if (!raw) return;
    const state = battles.get(activeRoomId);
    const moveObj = Generations.get(state?.gen || 9).moves.get(toID(raw));
    if (!moveObj || moveObj.name === "(No Move)" || moveObj.isZ || moveObj.isMax) {
      lastClearedNotice = `Unknown move: ${raw}`;
      return;
    }
    const oppMon = state?.oppTeam?.find((m) => m.key === oppKey);
    if (oppMon && oppMon.moves.length >= 4) {
      lastClearedNotice = `All 4 moves already confirmed for ${oppMon.species}`;
      return;
    }
    const cur = notesMap.get(oppKey) ?? { pinnedMoves: [] };
    const fmtKey = toID(state?.formatId);
    const spKey = toID(String(cur.species || oppMon?.species || "").replace(/-\*$/, ""));
    const allowedSet = dexSpeciesLearnsets.get(`${fmtKey}|${spKey}`);
    if (allowedSet?.length && !allowedSet.includes(toID(moveObj.name))) {
      lastClearedNotice = `${moveObj.name} is not allowed in ${state?.formatName || "this format"}`;
      return;
    }
    const moveId = toID(moveObj.name);
    const alreadyKnown =
      oppMon?.moves?.some((m) => toID(m) === moveId) ||
      (cur.pinnedMoves ?? []).some((m) => toID(m) === moveId);
    if (!alreadyKnown) {
      cur.pinnedMoves = [...(cur.pinnedMoves ?? []), moveObj.name];
      notesMap.set(oppKey, cur);
    }
    lastClearedNotice = "";
    openPicker = null;
  } else if (action === "remove-note-move" && oppKey && el.dataset.move) {
    const cur = notesMap.get(oppKey) ?? { pinnedMoves: [] };
    const rmId = toID(el.dataset.move);
    cur.pinnedMoves = (cur.pinnedMoves ?? []).filter((m) => toID(m) !== rmId);
    notesMap.set(oppKey, cur);
    lastClearedNotice = "";
  } else if (action === "set-my-form" && el.dataset.myKey) {
    const myMap = getOrCreateMap(myFormOverrides, activeRoomId);
    if (val === "__auto__") myMap.delete(el.dataset.myKey);
    else myMap.set(el.dataset.myKey, val);
    openPicker = null;
  }
}

function ensurePanel() {
  if (panelEl && document.body?.contains(panelEl)) return panelEl;
  if (!document.body) return null;

  panelEl = document.createElement("aside");
  panelEl.id = "ps-battle-assistant";
  panelEl.className = "ps-ba-root";
  if (panelPos) {
    panelEl.style.right = "auto";
    panelEl.style.bottom = "auto";
    panelEl.style.left = `${panelPos.left}px`;
    panelEl.style.top = `${panelPos.top}px`;
  }

  panelEl.addEventListener("click", (ev) => {
    if (ev.target?.tagName === "SELECT" || ev.target?.tagName === "INPUT" || ev.target?.closest?.(".ps-ba-stat-select")) {
      ev.stopPropagation();
      return;
    }
    const el = ev.target?.closest?.("[data-action]");
    if (!el) {
      if (openPicker && !ev.target?.closest?.(".ps-ba-picker-wrap")) {
        openPicker = null;
        render();
      }
      return;
    }

    const action = el.dataset.action;
    if (action === "set-stat-mod") return;
    ev.stopPropagation();
    if (action === "toggle-collapse") {
      collapsed = !collapsed;
      openPicker = null;
    } else if (action === "reset-notes" && activeRoomId) {
      roomNotes.delete(activeRoomId);
      myFormOverrides.delete(activeRoomId);
      lastClearedNotice = "";
      openPicker = null;
    } else if (action === "select-opp" && el.dataset.key) {
      if (el.dataset.key !== selectedOppKey) resetOppPreview();
      selectedOppKey = el.dataset.key;
      openPicker = null;
      lastClearedNotice = "";
    } else if (action === "select-my" && el.dataset.idx !== undefined) {
      if (Number(el.dataset.idx) !== selectedMyIdx) resetMyPreview();
      selectedMyIdx = Number(el.dataset.idx);
      openPicker = null;
    } else if (action === "select-room" && el.dataset.room) {
      activeRoomId = el.dataset.room;
      selectedOppKey = null;
      selectedMyIdx = null;
      resetMyPreview();
      resetOppPreview();
      openPicker = null;
      lastClearedNotice = "";
    } else if (action === "toggle-opp-tera") oppTeraOverride = !oppTeraOverride;
    else if (action === "toggle-my-tera") myTeraOverride = !myTeraOverride;
    else if (action === "toggle-opp-z") oppZOverride = !oppZOverride;
    else if (action === "toggle-my-z") myZOverride = !myZOverride;
    else if (action === "toggle-opp-max") oppMaxOverride = oppMaxOverride === false ? "max" : oppMaxOverride === "max" ? "gmax" : false;
    else if (action === "toggle-my-max") myMaxOverride = myMaxOverride === false ? "max" : myMaxOverride === "max" ? "gmax" : false;
    else if (action === "reset-stat" && el.dataset.side && el.dataset.stat) {
      if (el.dataset.side === "my" && el.dataset.stat in myStatOverrides) myStatOverrides[el.dataset.stat] = undefined;
      else if (el.dataset.side === "opp" && el.dataset.stat in oppStatOverrides) oppStatOverrides[el.dataset.stat] = undefined;
    } else if (action === "reset-stats") {
      myStatOverrides = emptyStatOverrides();
      oppStatOverrides = emptyStatOverrides();
    } else if (action === "toggle-rolls") showRolls = !showRolls;
    else handlePickerAction(action, el);

    render();
  });

  panelEl.addEventListener("change", (ev) => {
    const weatherSel = ev.target?.closest?.('[data-action="set-weather"]');
    if (weatherSel) {
      weatherOverride = weatherSel.value === "__auto__" ? undefined : weatherSel.value;
      render();
      return;
    }
    const terrainSel = ev.target?.closest?.('[data-action="set-terrain"]');
    if (terrainSel) {
      terrainOverride = terrainSel.value === "__auto__" ? undefined : terrainSel.value;
      render();
      return;
    }
    const sel = ev.target?.closest?.('[data-action="set-stat-mod"]');
    if (!sel) return;
    const { side, stat } = sel.dataset;
    const val = Math.max(-6, Math.min(6, Number(sel.value) || 0));
    if (side === "my" && stat in myStatOverrides) myStatOverrides[stat] = val;
    else if (side === "opp" && stat in oppStatOverrides) oppStatOverrides[stat] = val;
    render();
  });

  panelEl.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && ev.target?.classList?.contains?.("ps-ba-move-input")) {
      ev.preventDefault();
      ev.stopPropagation();
      const addBtn = panelEl?.querySelector?.('[data-action="add-note-move"]');
      if (addBtn) {
        handlePickerAction("add-note-move", addBtn);
        render();
      }
    }
  });

  document.addEventListener("click", (ev) => {
    const insidePanel = ev.composedPath ? ev.composedPath().includes(panelEl) : panelEl?.contains(ev.target);
    if (openPicker && panelEl && !insidePanel) {
      openPicker = null;
      render();
    }
    if (panelEl && battles.size > 0 && !insidePanel && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (!panelEl) return;
        const prevRoom = activeRoomId;
        syncPanelLayout(panelEl);
        if (activeRoomId !== prevRoom) render();
      });
    }
  });

  if (typeof window.addEventListener === "function") {
    window.addEventListener("resize", () => {
      if (panelEl) syncPanelLayout(panelEl);
    });
  }

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && openPicker) {
      openPicker = null;
      render();
    }
  });

  panelEl.addEventListener(
    "error",
    (ev) => {
      const img = ev.target;
      if (!img?.classList?.contains?.("ps-ba-slot-sprite")) return;
      const spriteUrl = img.dataset?.spriteUrl;
      if (spriteUrl) failedSprites.add(spriteUrl);
      const slot = img.closest?.(".ps-ba-slot");
      if (slot) slot.classList.add("is-sprite-error");
      img.remove();
    },
    true,
  );

  enableHeaderDrag(panelEl);
  document.body.appendChild(panelEl);
  return panelEl;
}

// ============================================================================
// SECTION 4: WebSocket Frame & Showdown Dex Listeners
// ============================================================================

function unwrapSockJs(raw) {
  if (raw.startsWith("a[")) {
    try {
      const arr = JSON.parse(raw.slice(1));
      if (Array.isArray(arr)) return arr.filter((x) => typeof x === "string");
    } catch {
      // Fall through to plain frame
    }
  }
  return [raw];
}

function handleRawPayload(raw) {
  if (!raw.includes(">battle-")) return;
  let currentRoom = null;
  const grouped = new Map();

  for (const frame of unwrapSockJs(raw)) {
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith(">")) {
        currentRoom = line.slice(1).trim() || null;
        continue;
      }
      if (!currentRoom || !currentRoom.startsWith("battle-")) continue;
      const bucket = grouped.get(currentRoom) ?? [];
      bucket.push(line);
      grouped.set(currentRoom, bucket);
    }
  }
  if (!grouped.size) return;

  for (const [roomId, roomLines] of grouped.entries()) {
    const chunk = roomLines.join("\n");
    if (chunk.includes("|deinit")) {
      deleteRoomState(roomId);
      if (activeRoomId === roomId) {
        activeRoomId = battles.keys().next().value ?? null;
        selectedOppKey = null;
        selectedMyIdx = null;
        resetMyPreview();
        resetOppPreview();
        openPicker = null;
      }
      continue;
    }
    if (chunk.includes("|init|battle") || !battles.has(roomId)) {
      battles.set(roomId, createInitialBattleState(roomId));
    }
    const state = battles.get(roomId);
    applyProtocolChunk(state, chunk);
    activeRoomId = roomId;

    if (state.formatId && !setProvider.getCachedFormat(state.formatId)) {
      settingsReady
        .then(() => setProvider.loadFormat(state.formatId))
        .then(() => scheduleRender())
        .catch(() => {});
    }
  }
  scheduleRender();
  if (!findShowdownBattleContext().visibleRoomEl && typeof setTimeout === "function") {
    setTimeout(() => scheduleRender(), 150);
  }
}

const dexSpeciesAbilities = new Map();
const dexSpeciesLearnsets = new Map();
const dexQueryRequested = new Set();

function queryDexAbilities(species, formatId = "") {
  const spId = toID(String(species ?? "").replace(/-\*$/, ""));
  if (!spId || spId === "unknown") return [];
  const fmtId = toID(formatId);
  const queryKey = `${fmtId}|${spId}`;
  const cached = dexSpeciesAbilities.get(spId);
  if (!dexQueryRequested.has(queryKey)) {
    dexQueryRequested.add(queryKey);
    try {
      window.postMessage({ source: "ps-assistant-dex-query", species, formatId }, "*");
    } catch {
      // Non-window test environment
    }
  }
  return cached ?? [];
}

window.addEventListener("message", (event) => {
  const fromSameWindow =
    event.source === window ||
    (typeof unsafeWindow !== "undefined" && event.source === unsafeWindow) ||
    event.origin === location.origin;
  if (!fromSameWindow) return;
  const data = event.data;
  if (typeof data?.payload === "string" && (data.source === "ps-assistant-ws" || data.source === "ps-assistant-sim")) {
    handleRawPayload(data.payload);
  } else if (data?.source === "ps-assistant-dex-result" && data.species) {
    const spId = toID(String(data.species).replace(/-\*$/, ""));
    const fmtId = toID(data.formatId ?? "");
    let updated = false;
    if (Array.isArray(data.abilities) && data.abilities.length) {
      dexSpeciesAbilities.set(spId, data.abilities);
      updated = true;
    }
    if (Array.isArray(data.learnset) && data.learnset.length) {
      dexSpeciesLearnsets.set(`${fmtId}|${spId}`, data.learnset);
      updated = true;
    }
    if (updated) scheduleRender();
  }
});
window.postMessage({ source: "ps-assistant-ready" }, "*");

// ============================================================================
// SECTION 5: UI Cards, Pickers, Stat Controls & Damage Tables
// ============================================================================

function hpFillClass(hp) {
  if (hp <= 25) return "is-low";
  if (hp <= 55) return "is-mid";
  return "";
}

const STATUS_META = {
  brn: {
    label: "Burned",
    svg: '<path d="M6.4 1.3c.3 1.7-.7 2.6-1.3 3.4-.5.7-.4 1.3.1 1.7.1-.7.7-1.3 1.2-1.8C7.7 5.7 8.8 7 8.8 8.6 8.8 10.2 7.5 11.2 6 11.2c-1.7 0-2.9-1.2-2.9-2.8 0-1.4.8-2.5 1.8-3.5.7-.7 1.3-1.6 1.5-3.6z"/>',
  },
  par: {
    label: "Paralyzed",
    svg: '<path d="M6.9 1.2L2.8 6.6h2.7L4.7 10.8l4.5-5.6H6.4z"/>',
  },
  psn: {
    label: "Poisoned",
    svg: '<path d="M6 1.5C4.5 3.6 3.1 5.4 3.1 7.4a2.9 2.9 0 005.8 0c0-2-1.4-3.8-2.9-5.9z"/>',
  },
  tox: {
    label: "Badly Poisoned",
    svg: '<circle cx="6" cy="5.4" r="3.4"/><rect x="4.3" y="8.2" width="3.4" height="2" rx="0.6"/><circle cx="4.8" cy="5.2" r="0.8" fill="currentColor" opacity="0.25"/><circle cx="7.2" cy="5.2" r="0.8" fill="currentColor" opacity="0.25"/>',
  },
  slp: {
    label: "Asleep",
    svg: '<path d="M7.8 2.1a4.2 4.2 0 102.3 7.1A3.6 3.6 0 017.8 2.1z"/>',
  },
  frz: {
    label: "Frozen",
    svg: '<path d="M6 1.3v9.4M1.9 3.6l8.2 4.8M10.1 3.6L1.9 8.4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>',
  },
};

function renderStatusMark(mon) {
  if (mon.fainted || !mon.status) return "";
  const code = String(mon.status).toLowerCase();
  const meta = STATUS_META[code];
  if (!meta) return "";
  return `<span class="ps-ba-status is-${code}" title="${meta.label} (${code.toUpperCase()})"><svg viewBox="0 0 12 12" aria-hidden="true">${meta.svg}</svg></span>`;
}

function renderTeamSlot({ mon, name, isSelected, attrs, extraClass = "", spriteUrl = "", spriteFailed = true, hasNote = false, statusFirst = false }) {
  const hp = mon.fainted ? 0 : (mon.hpPercent ?? 100);
  const statusLabel = !mon.fainted && mon.status && STATUS_META[mon.status] ? `, ${STATUS_META[mon.status].label}` : "";
  const statusHtml = renderStatusMark(mon);
  const dotsHtml = `${!statusFirst ? statusHtml : ""}${hasNote ? `<span class="ps-ba-dot is-noted" title="Has notes"></span>` : ""}${mon.active ? `<span class="ps-ba-dot is-active" title="Active"></span>` : ""}`;
  const spriteHtml = spriteFailed || !spriteUrl
    ? ""
    : `<img class="ps-ba-slot-sprite" src="${escapeHtml(spriteUrl)}" alt="${escapeHtml(name)}" data-sprite-url="${escapeHtml(spriteUrl)}" />`;
  return `<button type="button" class="ps-ba-slot ${extraClass} ${isSelected ? "is-selected" : ""} ${mon.fainted ? "is-fainted" : ""}" ${attrs} title="${escapeHtml(`${name} (${mon.fainted ? "Fainted" : `${hp}%${statusLabel}`})`)}">
    <div class="ps-ba-slot-top">
      ${statusFirst ? statusHtml : ""}${spriteHtml}
      <span class="ps-ba-slot-name">${escapeHtml(name)}</span>
      <span class="ps-ba-dots">${dotsHtml}</span>
    </div>
    <div class="ps-ba-slot-hp-row">
      <div class="ps-ba-hp-bar"><div class="ps-ba-hp-fill ${hpFillClass(hp)}" style="width:${hp}%"></div></div>
      <span class="ps-ba-slot-hp-txt">${mon.fainted ? "FNT" : `${hp}%`}</span>
    </div>
  </button>`;
}

function renderTeamMatrix(state, resolvedMyIdx, selectedOppKeyResolved, notesMap) {
  const mySlots = Array.from({ length: 6 }, (_, i) => {
    const mon = state.myTeam[i];
    if (!mon) return `<div class="ps-ba-slot is-empty">—</div>`;
    return renderTeamSlot({
      mon,
      name: mon.species,
      isSelected: i === resolvedMyIdx,
      attrs: `data-action="select-my" data-idx="${i}"`,
    });
  }).join("");

  const oppSlots = Array.from({ length: 6 }, (_, i) => {
    const mon = state.oppTeam[i];
    if (!mon) return `<div class="ps-ba-slot is-empty" title="Unrevealed Pokémon">?</div>`;
    const n = notesMap.get(mon.key);
    const hasNote = Boolean(n && (n.item !== undefined || n.ability || n.teraType || n.species || n.pinnedMoves?.length));
    const displayName = n?.species || mon.species;
    const spriteUrl = getPokemonSpriteUrl(state.gen, displayName);
    const spriteFailed = !spriteUrl || failedSprites.has(spriteUrl);
    return renderTeamSlot({
      mon,
      name: displayName,
      isSelected: mon.key === selectedOppKeyResolved,
      attrs: `data-action="select-opp" data-key="${escapeHtml(mon.key)}"`,
      extraClass: `is-opp-sprite ${spriteFailed ? "is-sprite-error" : ""}`,
      spriteUrl,
      spriteFailed,
      hasNote,
      statusFirst: true,
    });
  }).join("");

  return `<div class="ps-ba-team-grid">
    <div class="ps-ba-team-row"><div class="ps-ba-team-label is-you">You</div>${mySlots}</div>
    <div class="ps-ba-team-row"><div class="ps-ba-team-label is-opp">Opp</div>${oppSlots}</div>
  </div>`;
}

function renderAttrPicker({ type, label, value, tagText, stateClass, locked, oppKey, options, selectedVal, allowNone }) {
  const isOpen = !locked && openPicker?.type === type;
  const menuHtml = isOpen
    ? `<div class="ps-ba-popover ${type === "tera" ? "is-right" : ""}">
        <button type="button" class="ps-ba-pop-item ${selectedVal === undefined ? "is-selected" : ""}" data-action="set-note-${type}" data-opp-key="${escapeHtml(oppKey)}" data-val="__auto__">
          <span>Auto (Best guess)</span>
        </button>
        ${options
          .map((opt) => {
            const isSel = selectedVal !== undefined && toID(selectedVal) === toID(opt.value);
            return `<button type="button" class="ps-ba-pop-item ${isSel ? "is-selected" : ""}" data-action="set-note-${type}" data-opp-key="${escapeHtml(oppKey)}" data-val="${escapeHtml(opt.value)}">
              <span>${escapeHtml(opt.value)}</span>
              <span class="ps-ba-pop-prob">${pct(opt.probability)}</span>
            </button>`;
          })
          .join("")}
        ${
          allowNone
            ? `<button type="button" class="ps-ba-pop-item ${selectedVal === "" ? "is-selected" : ""}" data-action="set-note-${type}" data-opp-key="${escapeHtml(oppKey)}" data-val="">
                <span>None / No Item</span>
              </button>`
            : ""
        }
      </div>`
    : "";

  return `<div class="ps-ba-picker-wrap">
    <button type="button" class="ps-ba-attr-btn ${stateClass}" ${locked ? "disabled" : `data-action="open-picker" data-picker="${type}"`} title="${escapeHtml(locked ? `${label} confirmed in battle` : `Click to pick or pin ${label.toLowerCase()}`)}">
      <div class="ps-ba-attr-label">
        <span>${escapeHtml(label)}</span>
        <span class="ps-ba-pill-tag ${stateClass}">${escapeHtml(tagText)}</span>
      </div>
      <div class="ps-ba-attr-val">
        <span class="ps-ba-attr-text">${escapeHtml(value)}</span>
        ${locked ? "" : `<span>▾</span>`}
      </div>
    </button>
    ${menuHtml}
  </div>`;
}

const EV_STATS = [
  ["hp", "HP"],
  ["atk", "Atk"],
  ["def", "Def"],
  ["spa", "SpA"],
  ["spd", "SpD"],
  ["spe", "Spe"],
];
const EV_PRESETS = [
  { label: "Fast Physical", evs: { hp: 0, atk: 252, def: 0, spa: 0, spd: 4, spe: 252 }, nature: "Jolly" },
  { label: "Adamant Attacker", evs: { hp: 0, atk: 252, def: 0, spa: 0, spd: 4, spe: 252 }, nature: "Adamant" },
  { label: "Fast Special", evs: { hp: 0, atk: 0, def: 0, spa: 252, spd: 4, spe: 252 }, nature: "Timid" },
  { label: "Modest Special", evs: { hp: 0, atk: 0, def: 0, spa: 252, spd: 4, spe: 252 }, nature: "Modest" },
  { label: "Phys Tank", evs: { hp: 252, atk: 0, def: 252, spa: 0, spd: 4, spe: 0 }, nature: "Bold" },
  { label: "SpD Tank", evs: { hp: 252, atk: 0, def: 4, spa: 0, spd: 252, spe: 0 }, nature: "Calm" },
];

function formatEvSpread(evs, nature) {
  const parts = [];
  const vals = EV_STATS.map(([k]) => evs?.[k] ?? 0);
  if (vals[0] > 0 && vals.every((v) => v === vals[0])) {
    parts.push(`${vals[0]} All`);
  } else {
    for (const [k, lbl] of EV_STATS) {
      if ((evs?.[k] ?? 0) > 0) parts.push(`${evs[k]} ${lbl}`);
    }
  }
  return `${parts.length ? parts.join(" / ") : "0 EVs"} · ${nature || "Hardy"}`;
}

const spreadKey = (evs, nature) => `${EV_STATS.map(([k]) => evs?.[k] ?? 0).join("/")}|${nature || "Hardy"}`;

function renderEvSpreadControl(pred, notes, oppKey) {
  const hasEvNote = Boolean(notes.evs || notes.nature);
  const evRanges = pred.evRanges ?? {};
  const isSpreadWithinRanges = (evs) =>
    EV_STATS.every(([stat]) => {
      const range = evRanges[stat] ?? { min: 0, max: 252 };
      const value = evs?.[stat] ?? 0;
      return value >= range.min && value <= range.max;
    });
  const spreadMap = new Map();
  for (const s of pred.sets ?? []) {
    const evs = s.set?.evs ?? {};
    if (!isSpreadWithinRanges(evs)) continue;
    const nature = s.set?.nature ?? "Hardy";
    const key = spreadKey(evs, nature);
    const prev = spreadMap.get(key);
    if (prev) prev.prob += s.probability;
    else spreadMap.set(key, { key, evs, nature, prob: s.probability, label: formatEvSpread(evs, nature) });
  }
  const spreadRows = [...spreadMap.values()].sort((a, b) => b.prob - a.prob);
  const spreadProbTotal = spreadRows.reduce((total, spread) => total + spread.prob, 0) || 1;
  const probableSpreads = spreadRows.slice(0, 6).map((spread) => ({ ...spread, prob: spread.prob / spreadProbTotal }));
  const topSpread = probableSpreads[0];
  const topSet = pred.sets[0];
  const activeEvs = notes.evs ?? topSpread?.evs ?? topSet?.set?.evs ?? {};
  const activeNature = notes.nature ?? topSpread?.nature ?? topSet?.set?.nature ?? "Hardy";
  const activeEvKey = spreadKey(activeEvs, activeNature);
  const evText = formatEvSpread(activeEvs, activeNature);
  const evTag = hasEvNote ? "Note" : topSpread ? pct(topSpread.prob) : "Auto";
  const evCls = hasEvNote ? "is-noted" : "";
  const presetSpreads = EV_PRESETS.filter((p) => isSpreadWithinRanges(p.evs) && !spreadMap.has(spreadKey(p.evs, p.nature)));

  const evMenuHtml =
    openPicker?.type === "evs"
      ? `<div class="ps-ba-popover ps-ba-ev-popover">
          ${
            hasEvNote
              ? `<button type="button" class="ps-ba-pop-item" data-action="set-note-evs" data-opp-key="${escapeHtml(oppKey)}" data-val="__auto__">
                  <span>Auto (Reset EV Spread)</span>
                </button>`
              : ""
          }
          ${
            probableSpreads.length
              ? `<div class="ps-ba-ev-subhead">Probable Spreads</div>` +
                probableSpreads
                  .map(
                    (sp) => `<button type="button" class="ps-ba-pop-item ${hasEvNote && activeEvKey === sp.key ? "is-selected" : ""}" data-action="set-note-evs" data-opp-key="${escapeHtml(oppKey)}" data-val="${escapeHtml(JSON.stringify({ evs: sp.evs, nature: sp.nature }))}">
                      <span>${escapeHtml(sp.label)}</span>
                      <span class="ps-ba-pop-prob">${pct(sp.prob)}</span>
                    </button>`,
                  )
                  .join("")
              : ""
          }
          ${
            presetSpreads.length
              ? `<div class="ps-ba-ev-subhead">Common Presets</div>` +
                presetSpreads
                  .map(
                    (p) => `<button type="button" class="ps-ba-pop-item ${hasEvNote && activeEvKey === spreadKey(p.evs, p.nature) ? "is-selected" : ""}" data-action="set-note-evs" data-opp-key="${escapeHtml(oppKey)}" data-val="${escapeHtml(JSON.stringify({ evs: p.evs, nature: p.nature }))}">
                      <span>${escapeHtml(formatEvSpread(p.evs, p.nature))}</span>
                      <span class="ps-ba-pop-prob">${escapeHtml(p.label)}</span>
                    </button>`,
                  )
                  .join("")
              : ""
          }
          <div class="ps-ba-ev-editor">
            <div class="ps-ba-ev-subhead">Custom EVs &amp; Nature</div>
            <div class="ps-ba-ev-grid">
              ${EV_STATS.map(([k, lbl]) => {
                const range = evRanges[k] ?? { min: 0, max: 252 };
                const constrained = range.min > 0 || range.max < 252;
                return `<label class="ps-ba-ev-field" title="${constrained ? `Damage rolls support ${range.min}–${range.max} ${lbl} EVs` : `${lbl} EVs`}">
                  <span>${lbl}${constrained ? `<small class="ps-ba-ev-range">${range.min}–${range.max}</small>` : ""}</span>
                  <input type="number" class="ps-ba-ev-input" data-stat="${k}" min="${range.min}" max="${range.max}" step="4" value="${activeEvs[k] ?? 0}" />
                </label>`;
              }).join("")}
            </div>
            <div class="ps-ba-ev-actions">
              <select class="ps-ba-nature-select" aria-label="Opponent Nature">
                ${Object.keys(NATURES)
                  .map((n) => `<option value="${escapeHtml(n)}" ${n === activeNature ? "selected" : ""}>${escapeHtml(n)}</option>`)
                  .join("")}
              </select>
              <button type="button" class="ps-ba-ev-apply" data-action="set-note-evs-custom" data-opp-key="${escapeHtml(oppKey)}">Apply</button>
            </div>
          </div>
        </div>`
      : "";

  return `<div class="ps-ba-picker-wrap">
    <button type="button" class="ps-ba-ev-btn ${evCls}" data-action="open-picker" data-picker="evs" title="Click to choose probable EV spread or customize EVs">
      <div class="ps-ba-ev-left">
        <span class="ps-ba-ev-lbl">EV Spread</span>
        <span class="ps-ba-ev-text">${escapeHtml(evText)}</span>
      </div>
      <div class="ps-ba-ev-right">
        <span class="ps-ba-pill-tag ${evCls}">${escapeHtml(evTag)}</span>
        <span>▾</span>
      </div>
    </button>
    ${evMenuHtml}
  </div>`;
}

function renderTeambuilderCard(state, pred, calc, notes, oppForms, oppSpe) {
  const mon = pred.pokemon;
  const oppKey = mon.key;
  const effectiveSpecies = notes.species || mon.species;

  // Form toggle button + popover
  const oppFormHtml =
    oppForms.length > 1
      ? `<div class="ps-ba-picker-wrap">
          <button type="button" class="ps-ba-form-btn ${notes.species ? "is-noted" : ""}" data-action="open-picker" data-picker="opp-form" title="Toggle alternate form">
            Form: ${escapeHtml(effectiveSpecies)} ▾
          </button>
          ${
            openPicker?.type === "opp-form"
              ? `<div class="ps-ba-popover is-right">
                  <button type="button" class="ps-ba-pop-item ${!notes.species ? "is-selected" : ""}" data-action="set-note-opp-form" data-opp-key="${escapeHtml(oppKey)}" data-val="__auto__">
                    <span>Auto (${escapeHtml(mon.species)})</span>
                  </button>
                  ${oppForms
                    .map(
                      (f) => `<button type="button" class="ps-ba-pop-item ${notes.species && toID(notes.species) === toID(f) ? "is-selected" : ""}" data-action="set-note-opp-form" data-opp-key="${escapeHtml(oppKey)}" data-val="${escapeHtml(f)}">
                        <span>${escapeHtml(f)}</span>
                      </button>`,
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>`
      : "";

  // Most likely opponent speed pill
  const speedHtml =
    oppSpe !== undefined
      ? `<div class="ps-ba-speed-pill" title="${escapeHtml(`Most likely Speed: ${oppSpe}`)}">
          <span class="ps-ba-speed-lbl">SPE</span><span>${oppSpe}</span>
        </div>`
      : "";

  // Item / Ability / Tera interactive slots
  const itemConfirmed = Boolean(mon.item || mon.itemRemoved);
  const itemVal = mon.itemRemoved
    ? "None (removed)"
    : mon.item
      ? mon.item
      : notes.item !== undefined
        ? (notes.item || "None")
        : (pred.items[0]?.value ?? "Unknown");
  const itemTag = itemConfirmed ? "100%" : notes.item !== undefined ? "Note" : pred.items[0] ? pct(pred.items[0].probability) : "?";
  const itemCls = itemConfirmed ? "is-confirmed" : notes.item !== undefined ? "is-noted" : "";

  const abConfirmed = Boolean(mon.ability);
  const abVal = mon.ability ?? notes.ability ?? calc?.ability ?? pred.abilities[0]?.value ?? "Unknown";
  const abTag = abConfirmed ? "100%" : notes.ability ? "Note" : pred.abilities[0] ? pct(pred.abilities[0].probability) : "?";
  const abCls = abConfirmed ? "is-confirmed" : notes.ability ? "is-noted" : "";

  const teraConfirmed = Boolean(mon.terastallized && mon.teraType);
  const teraVal = (teraConfirmed ? mon.teraType : undefined) ?? notes.teraType ?? pred.teraTypes[0]?.value ?? "Unknown";
  const teraTag = teraConfirmed ? "100%" : notes.teraType ? "Note" : pred.teraTypes[0] ? pct(pred.teraTypes[0].probability) : "?";
  const teraCls = teraConfirmed ? "is-confirmed" : notes.teraType ? "is-noted" : "";

  const evSectionHtml = renderEvSpreadControl(pred, notes, oppKey);

  return `<div class="ps-ba-tb-card">
    <div class="ps-ba-tb-head">
      <div class="ps-ba-tb-title-group">
        <span class="ps-ba-mon-name">${escapeHtml(effectiveSpecies)}</span>
        ${mon.level && mon.level !== 100 ? `<span class="ps-ba-lvl">L${mon.level}</span>` : ""}
      </div>
      <div class="ps-ba-tb-right">
        ${oppFormHtml}
        ${speedHtml}
      </div>
    </div>
    <div class="ps-ba-attr-row">
      ${renderAttrPicker({
        type: "item",
        label: "Item",
        value: itemVal,
        tagText: itemTag,
        stateClass: itemCls,
        locked: itemConfirmed,
        oppKey,
        options: pred.baseItems,
        selectedVal: notes.item,
        allowNone: true,
      })}
      ${renderAttrPicker({
        type: "ability",
        label: "Ability",
        value: abVal,
        tagText: abTag,
        stateClass: abCls,
        locked: abConfirmed,
        oppKey,
        options: pred.baseAbilities,
        selectedVal: notes.ability,
        allowNone: false,
      })}
      ${
        state?.gen === 9 && !/champions/i.test(state?.formatId || "")
          ? renderAttrPicker({
              type: "tera",
              label: "Tera",
              value: teraVal,
              tagText: teraTag,
              stateClass: teraCls,
              locked: teraConfirmed,
              oppKey,
              options: pred.baseTeraTypes,
              selectedVal: notes.teraType,
              allowNone: false,
            })
          : ""
      }
    </div>
    ${evSectionHtml}
  </div>`;
}

const moveDatalistCache = new Map();
function getMoveDatalistHtml(genNum, formatId = "", oppSpecies = "", predBaseMoves = []) {
  const key = genNum || 9;
  const gen = Generations.get(key);
  const fmtId = toID(formatId);
  const spId = toID(String(oppSpecies).replace(/-\*$/, ""));
  const learnset = spId ? dexSpeciesLearnsets.get(`${fmtId}|${spId}`) : undefined;
  const isHackmons = /hackmon/i.test(fmtId);
  const cacheKey = `${key}|${fmtId}|${spId}|${learnset?.length ? `ls:${learnset.length}` : isHackmons ? "hack" : `base:${predBaseMoves.map((m) => toID(m.value)).join(",")}`}`;

  if (!moveDatalistCache.has(cacheKey)) {
    const names = new Set();
    if (learnset?.length) {
      for (const mvId of learnset) {
        const mv = gen.moves.get(mvId);
        if (mv && !mv.isZ && !mv.isMax && mv.name !== "(No Move)") names.add(mv.name);
      }
    } else if (!isHackmons && predBaseMoves.length) {
      for (const pm of predBaseMoves) {
        const mv = gen.moves.get(toID(pm.value));
        if (mv && !mv.isZ && !mv.isMax && mv.name !== "(No Move)") names.add(mv.name);
      }
    } else {
      for (const mv of gen.moves) {
        if (!mv.isZ && !mv.isMax && mv.name !== "(No Move)") names.add(mv.name);
      }
    }
    const opts = Array.from(names)
      .sort((a, b) => a.localeCompare(b))
      .map((name) => `<option value="${escapeHtml(name)}"></option>`)
      .join("");
    moveDatalistCache.set(cacheKey, `<datalist id="ps-ba-moves-datalist">${opts}</datalist>`);
  }
  return moveDatalistCache.get(cacheKey);
}

function renderCalcTable(title, moves, isDefense, confirmedMoveIds, pinnedMoveIds, defenderHpPercent = 100, oppKey = "", genNum = 9, oppSpecies = "", predBaseMoves = [], formatId = "") {
  const attacks = moves.filter((m) => !m.isStatus);
  const statuses = moves.filter((m) => m.isStatus);

  const rows = attacks
    .map((m) => {
      const koPctMatch = (m.koShort || "").match(/(\d+(?:\.\d+)?)%/);
      const highKoChance = Boolean(koPctMatch && Number(koPctMatch[1]) > 80);
      const isOhko = /\bOHKO\b/i.test(m.koShort || "") || m.maxPercent >= defenderHpPercent;
      const is2hko = !isOhko && (/\b2HKO\b/i.test(m.koShort || "") || m.maxPercent * 2 >= defenderHpPercent);
      const isDangerOpp = isDefense && (isOhko || highKoChance || m.maxPercent > defenderHpPercent * 0.8);
      const koClass = isDefense
        ? isDangerOpp
          ? "is-danger"
          : is2hko
            ? "is-warn"
            : ""
        : isOhko
          ? "is-ohko"
          : is2hko
            ? "is-2hko"
            : "is-yours";
      const moveId = toID(m.moveName);
      const isConfirmed = isDefense && confirmedMoveIds?.has(moveId);
      const isNoted = isDefense && !isConfirmed && pinnedMoveIds?.has(moveId);
      const probLabel = isConfirmed ? "100%" : isNoted ? "Note" : m.moveProbability !== undefined ? pct(m.moveProbability) : "—";
      const probClass = isConfirmed ? "is-confirmed" : isNoted ? "is-noted" : "";
      const rmBtn =
        isNoted && oppKey
          ? `<button type="button" class="ps-ba-move-rm" data-action="remove-note-move" data-opp-key="${escapeHtml(oppKey)}" data-move="${escapeHtml(m.moveName)}" title="Remove noted move">×</button>`
          : "";
      const chanceCell = isDefense ? `<td class="ps-ba-col-prob ${probClass}">${probLabel}${rmBtn}</td>` : "";
      const rollsTitle = m.rolls.length ? `Rolls (${m.minDamage}–${m.maxDamage} HP): ${m.rolls.join(", ")}` : m.koText;
      const rollsRow =
        showRolls && m.rolls.length
          ? `<tr class="ps-ba-rolls-row"><td colspan="${isDefense ? 4 : 3}">${m.minDamage}–${m.maxDamage} HP: [${m.rolls.join(", ")}]</td></tr>`
          : "";

      return `<tr title="${escapeHtml(rollsTitle)}">
        <td class="ps-ba-col-move">${escapeHtml(m.moveName)}</td>
        ${chanceCell}
        <td class="ps-ba-col-dmg ${koClass}">${m.minPercent}–${m.maxPercent}%</td>
        <td class="ps-ba-col-ko">${m.koShort ? `<span class="ps-ba-ko ${koClass}">${escapeHtml(m.koShort)}</span>` : "—"}</td>
      </tr>${rollsRow}`;
    })
    .join("");

  const statusNote = statuses.length
    ? `<div class="ps-ba-status-note">Status: ${statuses
        .map((s) => {
          const moveId = toID(s.moveName);
          const isConfirmed = isDefense && confirmedMoveIds?.has(moveId);
          const isNoted = isDefense && !isConfirmed && pinnedMoveIds?.has(moveId);
          const prob = isDefense && isNoted ? " (Note)" : isDefense && s.moveProbability !== undefined ? ` ${pct(s.moveProbability)}` : "";
          const rmBtn =
            isNoted && oppKey
              ? `<button type="button" class="ps-ba-move-rm" data-action="remove-note-move" data-opp-key="${escapeHtml(oppKey)}" data-move="${escapeHtml(s.moveName)}" title="Remove noted move">×</button>`
              : "";
          return `${escapeHtml(s.moveName)}${prob}${rmBtn}`;
        })
        .join(", ")}</div>`
    : "";

  const addMoveRow =
    isDefense && oppKey
      ? `<div class="ps-ba-move-add-row">
          <input type="text" class="ps-ba-move-input" list="ps-ba-moves-datalist" placeholder="+ Add ${escapeHtml(String(oppSpecies || "opp").replace(/-\*$/, ""))} move..." aria-label="Add opponent potential move" />
          <button type="button" class="ps-ba-move-add-btn" data-action="add-note-move" data-opp-key="${escapeHtml(oppKey)}">Add</button>
          ${getMoveDatalistHtml(genNum, formatId, oppSpecies, predBaseMoves)}
        </div>`
      : "";

  return `
    <div class="ps-ba-table-block">
      <div class="ps-ba-table-title ${isDefense ? "is-opp" : ""}">${escapeHtml(title)}</div>
      <table class="ps-ba-table">
        <thead>
          <tr>
            <th>Move</th>
            ${isDefense ? `<th class="is-right">Prob</th>` : ""}
            <th class="is-right">Dmg</th>
            <th class="is-right">KO</th>
          </tr>
        </thead>
        <tbody>
          ${rows || `<tr><td colspan="${isDefense ? 4 : 3}" class="ps-ba-muted">No attacking moves</td></tr>`}
        </tbody>
      </table>
      ${statusNote}
      ${addMoveRow}
    </div>`;
}

function renderPokeballLogo(cls = "ps-ba-stance-icon") {
  return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">
    <path fill="currentColor" d="M3.1 10.8a9 9 0 0 1 17.8 0h-5.6a3.5 3.5 0 0 0-6.6 0H3.1Z"/>
    <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="M3.1 13.2a9 9 0 0 0 17.8 0h-5.6a3.5 3.5 0 0 1-6.6 0H3.1Z"/>
    <circle cx="12" cy="12" r="2.1" fill="currentColor"/>
  </svg>`;
}

// ============================================================================
// SECTION 6: Top-Level Render Loop
// ============================================================================

function render() {
  const root = ensurePanel();
  if (!root) return;
  const { canCoverChat, standby } = syncPanelLayout(root);
  if (standby) {
    root.innerHTML = `<div class="ps-ba-standby" title="PS Battle Assistant active — join or open a battle">
      ${renderPokeballLogo("ps-ba-standby-icon")}
      <span class="ps-ba-standby-dot" aria-hidden="true"></span>
    </div>`;
    return;
  }
  const state = activeRoomId ? battles.get(activeRoomId) : undefined;
  const badge = state ? `<span class="ps-ba-badge">${escapeHtml(state.formatName)} · T${state.turn}</span>` : "";
  const resetBtn =
    state && hasAnyRoomNotes(activeRoomId)
      ? `<button type="button" class="ps-ba-btn" data-action="reset-notes" title="Clear pinned notes for this battle">Reset</button>`
      : "";
  if (state && !state.ended && lastExpandedRoom !== state.roomId) {
    collapsed = false;
    lastExpandedRoom = state.roomId;
  }
  if (state?.ended && autoCollapsedRoom !== state.roomId) {
    collapsed = true;
    autoCollapsedRoom = state.roomId;
  }
  const header = `<div class="ps-ba-header" title="${canCoverChat ? "Click – to minimize and show game chat" : "Drag to move"}">
    <div class="ps-ba-head-left">${renderPokeballLogo("ps-ba-stance-icon")}<span class="ps-ba-title">PS Battle Assistant</span>${badge}</div>
    <div class="ps-ba-head-right">${resetBtn}<button type="button" class="ps-ba-btn ps-ba-btn-collapse" data-action="toggle-collapse" title="${collapsed ? "Expand over chat" : "Minimize to view chat"}">${collapsed ? "+" : "–"}</button></div>
  </div>`;

  if (collapsed || !state) {
    root.innerHTML = `${header}${collapsed ? "" : `<div class="ps-ba-body"><div class="ps-ba-muted">Watching for active Pokémon Showdown battle... If a battle was already open before loading/reloading the extension, refresh this tab once.</div></div>`}`;
    return;
  }

  try {
    const notesMap = getOrCreateMap(roomNotes, activeRoomId);
  const myFormMap = getOrCreateMap(myFormOverrides, activeRoomId);

  const activeOpp = state.oppTeam.find((p) => p.active && !p.fainted) ?? state.oppTeam[0];
  if (activeOpp && activeOpp.key !== lastActiveOppKey) {
    lastActiveOppKey = activeOpp.key;
    selectedOppKey = null;
    resetOppPreview();
    openPicker = null;
  }
  const selectedOppMon = state.oppTeam.find((p) => p.key === selectedOppKey) ?? activeOpp;

  const activeMy = state.myTeam.find((p) => p.active && !p.fainted);
  const activeMySpecies = activeMy?.species ?? null;
  if (activeMySpecies && activeMySpecies !== lastActiveMySpecies) {
    lastActiveMySpecies = activeMySpecies;
    selectedMyIdx = null;
    resetMyPreview();
    openPicker = null;
  }
  const activeMyIdx = state.myTeam.findIndex((p) => p.active && !p.fainted);
  const resolvedMyIdx =
    selectedMyIdx !== null && state.myTeam[selectedMyIdx]
      ? selectedMyIdx
      : (activeMyIdx >= 0 ? activeMyIdx : 0);
  const myMon = state.myTeam[resolvedMyIdx];
  const myMonId = myMon ? toID(myMon.species) : "";
  const mySpeciesOverride = myMonId ? myFormMap.get(myMonId) : undefined;
  const effectiveMySpecies = mySpeciesOverride || myMon?.species;

  let selectedPred = null;
  let activeNotes = { pinnedMoves: [] };
  if (selectedOppMon) {
    const rawNotes = notesMap.get(selectedOppMon.key) ?? { pinnedMoves: [] };
    const lookupSpecies = rawNotes.species || selectedOppMon.species;
    const dexAbilities = queryDexAbilities(lookupSpecies, state.formatId);
    const candidates = setProvider.getSetsForSpecies(
      state.formatId,
      lookupSpecies,
      selectedOppMon.level,
      selectedOppMon.moves,
      selectedOppMon.species,
      dexAbilities,
    );
    const usageStats = setProvider.getStatsForSpecies(state.formatId, lookupSpecies, selectedOppMon.species);
    selectedPred = predictPokemonSets(state.gen, selectedOppMon, candidates, rawNotes, dexAbilities, {
      formatId: state.formatId,
      usageStats,
    });
    activeNotes = selectedPred.notes;
    notesMap.set(selectedOppMon.key, activeNotes);
    if (selectedPred.clearedNotes.length) {
      lastClearedNotice = selectedPred.clearedNotes[0];
    }
  }

  const matchups =
    selectedPred && myMon
      ? calculateMatchups(state, myMon, selectedPred, 1, {
          oppTera: oppTeraOverride,
          myTera: myTeraOverride,
          oppZ: oppZOverride,
          myZ: myZOverride,
          oppMax: oppMaxOverride,
          myMax: myMaxOverride,
          weather: weatherOverride,
          terrain: terrainOverride,
          mySpecies: mySpeciesOverride,
          myBoostOverrides: myStatOverrides,
          oppBoostOverrides: oppStatOverrides,
          notes: activeNotes,
        })
      : [];
  const calc = matchups[0];
  const oppSpe = calc?.oppSpe ?? (selectedPred ? estimateOpponentSpeed(state, selectedPred, { notes: activeNotes }) : undefined);

  const showRoomTabs = battles.size > 1 && !findShowdownBattleContext().hasBattleRooms;
  const roomTabs = showRoomTabs
    ? `<div class="ps-ba-row-tabs">${Array.from(battles.keys())
        .map((id) => `<button type="button" class="ps-ba-tab ${id === activeRoomId ? "is-active" : ""}" data-action="select-room" data-room="${escapeHtml(id)}">${escapeHtml(id.replace("battle-", ""))}</button>`)
        .join("")}</div>`
    : "";

  const teamMatrixHtml = renderTeamMatrix(state, resolvedMyIdx, selectedOppMon?.key, notesMap);

  const oppForms = selectedOppMon ? getAvailableForms(state.gen, selectedOppMon.species, state.formatId) : [];
  const myForms = myMon ? getAvailableForms(state.gen, myMon.species, state.formatId) : [];

  const myFormHtml =
    myMon && myForms.length > 1
      ? `<div class="ps-ba-picker-wrap">
          <button type="button" class="ps-ba-form-btn ${mySpeciesOverride ? "is-noted" : ""}" data-action="open-picker" data-picker="my-form" title="Toggle your Pokémon's form">
            Your Form: ${escapeHtml(effectiveMySpecies)} ▾
          </button>
          ${
            openPicker?.type === "my-form"
              ? `<div class="ps-ba-popover">
                  <button type="button" class="ps-ba-pop-item ${!mySpeciesOverride ? "is-selected" : ""}" data-action="set-my-form" data-my-key="${escapeHtml(myMonId)}" data-val="__auto__">
                    <span>Auto (${escapeHtml(myMon.species)})</span>
                  </button>
                  ${myForms
                    .map(
                      (f) => `<button type="button" class="ps-ba-pop-item ${mySpeciesOverride && toID(mySpeciesOverride) === toID(f) ? "is-selected" : ""}" data-action="set-my-form" data-my-key="${escapeHtml(myMonId)}" data-val="${escapeHtml(f)}">
                        <span>${escapeHtml(f)}</span>
                      </button>`,
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>`
      : "";

  const fallbackNotice = [
    calc?.myCalcFallback ? `Using base ${calc.myCalcFallback.base} stats (${calc.myCalcFallback.requested} not in calc data)` : "",
    calc?.oppCalcFallback ? `Using base ${calc.oppCalcFallback.base} stats (${calc.oppCalcFallback.requested} not in calc data)` : "",
    calc?.intimidatePreview ?? "",
  ]
    .filter(Boolean)
    .join(" · ");
  const noticeText = [lastClearedNotice, fallbackNotice].filter(Boolean).join(" · ");

  const renderModRow = (side, labelText, teraOn, autoStages, overrides, rightBtnHtml) => {
    const teraAction = side === "my" ? "toggle-my-tera" : "toggle-opp-tera";
    const statCells = STAT_MOD_KEYS.map(({ key, label }) => {
      const isManual = overrides[key] !== undefined;
      const val = isManual ? overrides[key] : (autoStages?.[key] ?? 0);
      const cls = [
        val > 0 ? "is-pos" : val < 0 ? "is-neg" : "",
        isManual ? "is-manual" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const options = STAGE_VALUES.map(
        (n) => `<option value="${n}" ${n === val ? "selected" : ""}>${n > 0 ? `+${n}` : n}</option>`,
      ).join("");
      return `<div class="ps-ba-stat-chip ${cls}" title="${isManual ? `Manual ${label} override (${val > 0 ? `+${val}` : val}). Click ${label} to revert to Auto.` : `Auto ${label} stage (${val > 0 ? `+${val}` : val}). Pick a value to override.`}">
        <button type="button" class="ps-ba-stat-lbl" data-action="reset-stat" data-side="${side}" data-stat="${key}" title="Revert ${label} to Auto">${label}</button>
        <select class="ps-ba-stat-select" data-action="set-stat-mod" data-side="${side}" data-stat="${key}" aria-label="${side === "my" ? "Your" : "Opponent"} ${label} stage">${options}</select>
      </div>`;
    }).join("");
    const zOn = side === "my" ? myZOverride : oppZOverride;
    const zAction = side === "my" ? "toggle-my-z" : "toggle-opp-z";
    const maxOn = side === "my" ? myMaxOverride : oppMaxOverride;
    const maxAction = side === "my" ? "toggle-my-max" : "toggle-opp-max";
    const supportsTera = state?.gen === 9 && !/champions/i.test(state?.formatId || "");
    const supportsZ = state?.gen === 7 || /nationaldex|natdex/i.test(state?.formatId || "");
    const supportsMax = state?.gen === 8;
    const modeToggles = [];
    if (supportsTera) modeToggles.push(`<button type="button" class="ps-ba-toggle ${teraOn ? "is-on" : ""}" data-action="${teraAction}">Tera</button>`);
    if (supportsZ) modeToggles.push(`<button type="button" class="ps-ba-toggle ${zOn ? "is-on" : ""}" data-action="${zAction}">Z</button>`);
    if (supportsMax) modeToggles.push(`<button type="button" class="ps-ba-toggle ${maxOn ? "is-on" : ""}" data-action="${maxAction}">${maxOn === "gmax" ? "Gmax" : "Max"}</button>`);
    const modeToggleHtml = modeToggles.slice(0, 2).join("");
    return `<div class="ps-ba-stat-row">
      <div class="ps-ba-team-label ${side === "my" ? "is-you" : "is-opp"}">${labelText}</div>
      ${modeToggleHtml}
      ${statCells}
      ${rightBtnHtml}
    </div>`;
  };

  const myAutoBoosts = calc?.myEffectiveBoosts ?? myMon?.boosts;
  const oppAutoBoosts = calc?.oppEffectiveBoosts ?? selectedOppMon?.boosts;
  const hasAnyStatOverride =
    STAT_MOD_KEYS.some(({ key }) => myStatOverrides[key] !== undefined || oppStatOverrides[key] !== undefined) ||
    weatherOverride !== undefined ||
    terrainOverride !== undefined;
  const weatherVal = weatherOverride === undefined ? "__auto__" : weatherOverride;
  const terrainVal = terrainOverride === undefined ? "__auto__" : terrainOverride;
  const weatherLabel = state.field?.weather || "None";
  const terrainLabel = state.field?.terrain || "None";
  const fieldRowHtml = `<div class="ps-ba-stat-row">
    <div class="ps-ba-team-label">Field</div>
    <select class="ps-ba-stat-select ${weatherOverride !== undefined ? "is-manual" : ""}" data-action="set-weather" aria-label="Weather override">
      <option value="__auto__" ${weatherVal === "__auto__" ? "selected" : ""}>Weather: Auto (${escapeHtml(weatherLabel)})</option>
      <option value="" ${weatherVal === "" ? "selected" : ""}>None</option>
      <option value="Sun" ${weatherVal === "Sun" ? "selected" : ""}>Sun</option>
      <option value="Rain" ${weatherVal === "Rain" ? "selected" : ""}>Rain</option>
      <option value="Sand" ${weatherVal === "Sand" ? "selected" : ""}>Sand</option>
      <option value="Snow" ${weatherVal === "Snow" ? "selected" : ""}>Snow</option>
    </select>
    <select class="ps-ba-stat-select ${terrainOverride !== undefined ? "is-manual" : ""}" data-action="set-terrain" aria-label="Terrain override">
      <option value="__auto__" ${terrainVal === "__auto__" ? "selected" : ""}>Terrain: Auto (${escapeHtml(terrainLabel)})</option>
      <option value="" ${terrainVal === "" ? "selected" : ""}>None</option>
      <option value="Electric" ${terrainVal === "Electric" ? "selected" : ""}>Electric</option>
      <option value="Grassy" ${terrainVal === "Grassy" ? "selected" : ""}>Grassy</option>
      <option value="Misty" ${terrainVal === "Misty" ? "selected" : ""}>Misty</option>
      <option value="Psychic" ${terrainVal === "Psychic" ? "selected" : ""}>Psychic</option>
    </select>
  </div>`;
  const rollsBtn = `<button type="button" class="ps-ba-toggle ${showRolls ? "is-on" : ""}" data-action="toggle-rolls">Rolls</button>`;
  const resetStatsBtn = `<button type="button" class="ps-ba-toggle" data-action="reset-stats" ${hasAnyStatOverride ? "" : "disabled"} title="Revert all manual stat stage overrides to Auto">Auto</button>`;

  const controlsBar = `<div class="ps-ba-controls-stack">
    ${renderModRow("my", "You", myTeraOverride, myAutoBoosts, myStatOverrides, '<span class="ps-ba-toggle-spacer"></span>')}
    ${renderModRow("opp", "Opp", oppTeraOverride, oppAutoBoosts, oppStatOverrides, resetStatsBtn)}
    ${fieldRowHtml}
    ${
      myFormHtml || noticeText
        ? `<div class="ps-ba-controls-bar">
            <div class="ps-ba-controls">${myFormHtml}${noticeText ? `<span class="ps-ba-notice">${escapeHtml(noticeText)}</span>` : ""}</div>
          </div>`
        : ""
    }
  </div>`;

  const confirmedMoveIds = new Set((selectedPred?.pokemon.moves ?? []).map((m) => toID(m)));
  const pinnedMoveIds = new Set((activeNotes.pinnedMoves ?? []).map((m) => toID(m)));
  const oppDisplayName = calc?.species ?? activeNotes.species ?? selectedOppMon?.species ?? "Opponent";
  const myHpLabel = myMon?.fainted ? "FNT" : `${myMon?.hpPercent ?? 100}%`;
  const oppHpLabel = selectedOppMon?.fainted ? "FNT" : `${selectedOppMon?.hpPercent ?? 100}%`;
  const myDefHpPct = myMon?.fainted ? 1 : (myMon?.hpPercent ?? 100);
  const oppDefHpPct = selectedOppMon?.fainted ? 1 : (selectedOppMon?.hpPercent ?? 100);

  root.innerHTML = `${header}<div class="ps-ba-body">
    ${roomTabs}
    ${teamMatrixHtml}
    ${
      selectedPred
        ? `${renderTeambuilderCard(state, selectedPred, calc, activeNotes, oppForms, oppSpe)}
           ${controlsBar}
           ${
             calc
               ? `${renderCalcTable(`${effectiveMySpecies} (${myHpLabel}) → ${oppDisplayName} (${oppHpLabel})`, calc.myMovesToOpp, false, undefined, undefined, oppDefHpPct)}
                  ${renderCalcTable(`${oppDisplayName} (${oppHpLabel}) → ${effectiveMySpecies} (${myHpLabel})`, calc.oppMovesToMe, true, confirmedMoveIds, pinnedMoveIds, myDefHpPct, selectedOppMon?.key ?? "", state.gen, oppDisplayName, selectedPred?.baseMoves ?? [], state.formatId)}`
               : `<div class="ps-ba-muted">${escapeHtml(myMon ? `Calc unavailable for ${effectiveMySpecies} vs ${oppDisplayName}.` : "Waiting for active Pokémon data...")}</div>`
           }`
        : `<div class="ps-ba-muted">Waiting for opponent Pokémon...</div>`
    }
  </div>`;
  } catch (err) {
    console.error("[PS Battle Assistant]", err);
    root.innerHTML = `${header}<div class="ps-ba-body"><div class="ps-ba-notice">Render error: ${escapeHtml(err?.message || String(err))}</div></div>`;
  }
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render, { once: true });
else render();
