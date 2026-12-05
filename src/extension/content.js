import { toID } from "@smogon/calc";
import { calculateMatchups, estimateOpponentSpeed, getAvailableForms, getPokemonSpriteUrl } from "../core/damage-calc.js";
import { applyProtocolChunk, createInitialBattleState } from "../core/protocol-parser.js";
import { predictPokemonSets } from "../core/set-predictor.js";
import { FormatSetProvider } from "../core/set-provider.js";
import { extApi } from "./browser-api.js";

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

let activeRoomId = null;
let selectedOppKey = null;
let lastActiveOppKey = null;
let selectedMyIdx = null;
let lastActiveMySpecies = null;
let oppTeraOverride = false;
let myTeraOverride = false;
let oppBoostOverride = 0;
let showRolls = false;
let collapsed = false;
let openPicker = null; // { type: 'item'|'ability'|'tera'|'opp-form'|'my-form'|'move', slotIdx?: number }
let lastClearedNotice = "";
let panelPos = null; // { left, top } once dragged
let panelEl = null;
let roomObserver = null;
let observedRoomEl = null;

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
    if (panelEl) syncPanelLayout(panelEl);
  });
  roomObserver.observe(roomEl, { attributes: true, attributeFilter: ["style", "class"] });
}

function syncPanelLayout(root) {
  if (!root) return false;
  const ctx = findShowdownBattleContext();
  if (ctx.hasBattleRooms && typeof document.getElementById === "function") {
    for (const roomId of Array.from(battles.keys())) {
      if (!document.getElementById(`room-${roomId}`)) {
        battles.delete(roomId);
        roomNotes.delete(roomId);
        myFormOverrides.delete(roomId);
      }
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

  if (ctx.hasBattleRooms && !ctx.visibleRoomEl) {
    root.classList.add("is-hidden");
    return Boolean(ctx.logEl);
  }
  root.classList.remove("is-hidden");

  const logRect = ctx.logEl?.getBoundingClientRect?.();
  const roomRect = ctx.visibleRoomEl?.getBoundingClientRect?.();
  const canCoverChat = Boolean(logRect && roomRect && logRect.width >= 260 && roomRect.height >= 200);

  if (canCoverChat && !collapsed) {
    const left = Math.round(logRect.left);
    const top = Math.round(Math.min(roomRect.top, logRect.top));
    const right = Math.round(Math.max(roomRect.right, logRect.right));
    const bottom = Math.round(Math.max(roomRect.bottom, logRect.bottom));
    root.classList.add("is-docked");
    root.style.left = `${left}px`;
    root.style.top = `${top}px`;
    root.style.width = `${Math.max(300, right - left)}px`;
    root.style.height = `${Math.max(240, bottom - top)}px`;
    root.style.right = "auto";
    root.style.bottom = "auto";
  } else {
    root.classList.remove("is-docked");
    root.style.width = collapsed ? "270px" : "";
    root.style.height = "";
    if (panelPos && !collapsed && !canCoverChat) {
      root.style.left = `${panelPos.left}px`;
      root.style.top = `${panelPos.top}px`;
      root.style.right = "auto";
      root.style.bottom = "auto";
    } else {
      root.style.left = "";
      root.style.top = "";
      root.style.right = "";
      root.style.bottom = "";
    }
  }
  return canCoverChat;
}

function getRoomNotesMap(roomId) {
  let map = roomNotes.get(roomId);
  if (!map) {
    map = new Map();
    roomNotes.set(roomId, map);
  }
  return map;
}

function getMyFormMap(roomId) {
  let map = myFormOverrides.get(roomId);
  if (!map) {
    map = new Map();
    myFormOverrides.set(roomId, map);
  }
  return map;
}

function hasAnyRoomNotes(roomId) {
  if (!roomId) return false;
  const myForms = myFormOverrides.get(roomId);
  if (myForms && myForms.size > 0) return true;
  const notes = roomNotes.get(roomId);
  if (!notes) return false;
  for (const n of notes.values()) {
    if (n.item !== undefined || n.ability || n.teraType || n.species || n.pinnedMoves?.length) return true;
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

function handlePickerAction(action, el) {
  if (!activeRoomId) return;
  const state = battles.get(activeRoomId);
  if (!state) return;

  if (action === "open-picker") {
    const type = el.dataset.picker;
    const slotIdx = el.dataset.slot !== undefined ? Number(el.dataset.slot) : undefined;
    const same = openPicker?.type === type && openPicker?.slotIdx === slotIdx;
    openPicker = same ? null : { type, slotIdx };
    return;
  }

  const notesMap = getRoomNotesMap(activeRoomId);
  const oppKey = el.dataset.oppKey || selectedOppKey;
  const cur = oppKey ? (notesMap.get(oppKey) ?? { pinnedMoves: [] }) : { pinnedMoves: [] };

  if (action === "set-note-item" && oppKey) {
    const val = el.dataset.val;
    if (val === "__auto__") delete cur.item;
    else cur.item = val;
    notesMap.set(oppKey, cur);
    openPicker = null;
  } else if (action === "set-note-ability" && oppKey) {
    const val = el.dataset.val;
    if (val === "__auto__") delete cur.ability;
    else cur.ability = val;
    notesMap.set(oppKey, cur);
    openPicker = null;
  } else if (action === "set-note-tera" && oppKey) {
    const val = el.dataset.val;
    if (val === "__auto__") delete cur.teraType;
    else cur.teraType = val;
    notesMap.set(oppKey, cur);
    openPicker = null;
  } else if (action === "set-note-opp-form" && oppKey) {
    const val = el.dataset.val;
    if (val === "__auto__") delete cur.species;
    else cur.species = val;
    notesMap.set(oppKey, cur);
    openPicker = null;
  } else if (action === "set-note-move" && oppKey) {
    const val = el.dataset.val;
    const pinIdx = Number(el.dataset.pinIdx);
    const pins = [...(cur.pinnedMoves ?? [])];
    if (val === "__auto__") {
      if (pinIdx >= 0 && pinIdx < pins.length) pins.splice(pinIdx, 1);
    } else if (pinIdx >= 0 && pinIdx < pins.length) {
      pins[pinIdx] = val;
    } else {
      pins.push(val);
    }
    cur.pinnedMoves = pins;
    notesMap.set(oppKey, cur);
    openPicker = null;
  } else if (action === "set-my-form" && el.dataset.myKey) {
    const myMap = getMyFormMap(activeRoomId);
    const val = el.dataset.val;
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
    const el = ev.target?.closest?.("[data-action]");
    if (!el) {
      if (openPicker && !ev.target?.closest?.(".ps-ba-picker-wrap")) {
        openPicker = null;
        render();
      }
      return;
    }

    const action = el.dataset.action;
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
      selectedOppKey = el.dataset.key;
      openPicker = null;
      lastClearedNotice = "";
    } else if (action === "select-my" && el.dataset.idx !== undefined) {
      selectedMyIdx = Number(el.dataset.idx);
      openPicker = null;
    } else if (action === "select-room" && el.dataset.room) {
      activeRoomId = el.dataset.room;
      selectedOppKey = null;
      selectedMyIdx = null;
      openPicker = null;
      lastClearedNotice = "";
    } else if (action === "toggle-opp-tera") oppTeraOverride = !oppTeraOverride;
    else if (action === "toggle-my-tera") myTeraOverride = !myTeraOverride;
    else if (action === "toggle-opp-boost" && el.dataset.val !== undefined) {
      const val = Number(el.dataset.val);
      oppBoostOverride = oppBoostOverride === val ? 0 : val;
    } else if (action === "toggle-rolls") showRolls = !showRolls;
    else handlePickerAction(action, el);

    render();
  });

  document.addEventListener("click", (ev) => {
    const insidePanel = ev.composedPath ? ev.composedPath().includes(panelEl) : panelEl?.contains(ev.target);
    if (openPicker && panelEl && !insidePanel) {
      openPicker = null;
      render();
    }
    if (panelEl && !insidePanel && typeof requestAnimationFrame === "function") {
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
      battles.delete(roomId);
      roomNotes.delete(roomId);
      myFormOverrides.delete(roomId);
      if (activeRoomId === roomId) {
        activeRoomId = battles.keys().next().value ?? null;
        selectedOppKey = null;
        selectedMyIdx = null;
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
        .then(() => render())
        .catch(() => {});
    }
  }
  render();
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
  }
});
window.postMessage({ source: "ps-assistant-ready" }, "*");

function hpFillClass(hp) {
  if (hp <= 25) return "is-low";
  if (hp <= 55) return "is-mid";
  return "";
}

function renderTeamMatrix(state, resolvedMyIdx, selectedOppKeyResolved, notesMap) {
  const mySlots = Array.from({ length: 6 }, (_, i) => {
    const mon = state.myTeam[i];
    if (!mon) return `<div class="ps-ba-slot is-empty">—</div>`;
    const isSelected = i === resolvedMyIdx;
    const hp = mon.fainted ? 0 : (mon.hpPercent ?? 100);
    return `<button type="button" class="ps-ba-slot ${isSelected ? "is-selected" : ""} ${mon.fainted ? "is-fainted" : ""}" data-action="select-my" data-idx="${i}" title="${escapeHtml(`${mon.species} (${mon.fainted ? "Fainted" : `${hp}%`})`)}">
      <div class="ps-ba-slot-top">
        <span class="ps-ba-slot-name">${escapeHtml(mon.species)}</span>
        <span class="ps-ba-dots">${mon.active ? `<span class="ps-ba-dot is-active" title="Active"></span>` : ""}</span>
      </div>
      <div class="ps-ba-slot-hp-row">
        <div class="ps-ba-hp-bar"><div class="ps-ba-hp-fill ${hpFillClass(hp)}" style="width:${hp}%"></div></div>
        <span class="ps-ba-slot-hp-txt">${mon.fainted ? "FNT" : `${hp}%`}</span>
      </div>
    </button>`;
  }).join("");

  const oppSlots = Array.from({ length: 6 }, (_, i) => {
    const mon = state.oppTeam[i];
    if (!mon) return `<div class="ps-ba-slot is-empty" title="Unrevealed Pokémon">?</div>`;
    const isSelected = mon.key === selectedOppKeyResolved;
    const hp = mon.fainted ? 0 : (mon.hpPercent ?? 100);
    const n = notesMap.get(mon.key);
    const hasNote = Boolean(n && (n.item !== undefined || n.ability || n.teraType || n.species || n.pinnedMoves?.length));
    const displayName = n?.species || mon.species;
    const spriteUrl = getPokemonSpriteUrl(state.gen, displayName);
    const spriteFailed = !spriteUrl || failedSprites.has(spriteUrl);
    return `<button type="button" class="ps-ba-slot is-opp-sprite ${isSelected ? "is-selected" : ""} ${mon.fainted ? "is-fainted" : ""} ${spriteFailed ? "is-sprite-error" : ""}" data-action="select-opp" data-key="${escapeHtml(mon.key)}" title="${escapeHtml(`${displayName} (${mon.fainted ? "Fainted" : `${hp}%`})`)}">
      <div class="ps-ba-slot-top">
        ${
          spriteFailed
            ? ""
            : `<img class="ps-ba-slot-sprite" src="${escapeHtml(spriteUrl)}" alt="${escapeHtml(displayName)}" data-sprite-url="${escapeHtml(spriteUrl)}" />`
        }
        <span class="ps-ba-slot-name">${escapeHtml(displayName)}</span>
        <span class="ps-ba-dots">
          ${hasNote ? `<span class="ps-ba-dot is-noted" title="Has notes"></span>` : ""}
          ${mon.active ? `<span class="ps-ba-dot is-active" title="Active"></span>` : ""}
        </span>
      </div>
      <div class="ps-ba-slot-hp-row">
        <div class="ps-ba-hp-bar"><div class="ps-ba-hp-fill ${hpFillClass(hp)}" style="width:${hp}%"></div></div>
        <span class="ps-ba-slot-hp-txt">${mon.fainted ? "FNT" : `${hp}%`}</span>
      </div>
    </button>`;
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
          <span>Spe ${oppSpe}</span>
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

  // 4 Teambuilder Move Slots
  const confirmedMoves = mon.moves.slice(0, 4);
  const pinnedMoves = notes.pinnedMoves ?? [];
  const usedIds = new Set([...confirmedMoves, ...pinnedMoves].map((m) => toID(m)));
  const autoMoves = pred.moves.filter((m) => !usedIds.has(toID(m.value)));

  const slots = [];
  for (const m of confirmedMoves) slots.push({ name: m, kind: "confirmed", prob: 1 });
  pinnedMoves.forEach((m, pinIdx) => {
    if (slots.length < 4) slots.push({ name: m, kind: "noted", prob: 1, pinIdx });
  });
  for (const m of autoMoves) {
    if (slots.length >= 4) break;
    slots.push({ name: m.value, kind: "auto", prob: m.probability });
  }
  while (slots.length < 4) slots.push({ name: "Unknown", kind: "empty", prob: 0 });

  const baseCandidates = pred.baseMoves.filter((m) => !confirmedMoves.some((cm) => toID(cm) === toID(m.value))).slice(0, 10);

  const movesGridHtml = slots
    .map((slot, slotIdx) => {
      if (slot.kind === "confirmed") {
        return `<div class="ps-ba-move-slot is-confirmed" title="Confirmed in battle">
          <span class="ps-ba-move-slot-name">${escapeHtml(slot.name)}</span>
          <span class="ps-ba-pill-tag is-confirmed">100%</span>
        </div>`;
      }
      const isOpen = openPicker?.type === "move" && openPicker?.slotIdx === slotIdx;
      const isRight = slotIdx % 2 === 1;
      const tag = slot.kind === "noted" ? "Note" : slot.kind === "auto" ? pct(slot.prob) : "—";
      const cls = slot.kind === "noted" ? "is-noted" : "";
      const pinIdx = slot.kind === "noted" ? slot.pinIdx : -1;

      const menu = isOpen
        ? `<div class="ps-ba-popover ${isRight ? "is-right" : ""}">
            ${
              slot.kind === "noted"
                ? `<button type="button" class="ps-ba-pop-item" data-action="set-note-move" data-opp-key="${escapeHtml(oppKey)}" data-pin-idx="${pinIdx}" data-val="__auto__">
                    <span>Clear pin (Auto)</span>
                  </button>`
                : ""
            }
            ${
              baseCandidates.length
                ? baseCandidates
                    .map(
                      (c) => `<button type="button" class="ps-ba-pop-item ${toID(slot.name) === toID(c.value) ? "is-selected" : ""}" data-action="set-note-move" data-opp-key="${escapeHtml(oppKey)}" data-pin-idx="${pinIdx}" data-val="${escapeHtml(c.value)}">
                        <span>${escapeHtml(c.value)}</span>
                        <span class="ps-ba-pop-prob">${pct(c.probability)}</span>
                      </button>`,
                    )
                    .join("")
                : `<div class="ps-ba-muted" style="padding:4px 6px;">No candidate moves available</div>`
            }
          </div>`
        : "";

      return `<div class="ps-ba-picker-wrap">
        <button type="button" class="ps-ba-move-slot ${cls}" data-action="open-picker" data-picker="move" data-slot="${slotIdx}" title="Click to pin predicted move">
          <span class="ps-ba-move-slot-name">${escapeHtml(slot.name)}</span>
          <span class="ps-ba-pill-tag ${cls}">${tag}</span>
        </button>
        ${menu}
      </div>`;
    })
    .join("");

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
      ${renderAttrPicker({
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
      })}
    </div>
    <div class="ps-ba-moves-grid">${movesGridHtml}</div>
  </div>`;
}

function renderCalcTable(title, moves, isDefense, confirmedMoveIds, pinnedMoveIds, defenderHpPercent = 100) {
  const attacks = moves.filter((m) => !m.isStatus);
  const statuses = moves.filter((m) => m.isStatus);

  const rows = attacks
    .map((m) => {
      const isOhko = /\bOHKO\b/i.test(m.koShort || "") || m.maxPercent >= defenderHpPercent;
      const is2hko = !isOhko && (/\b2HKO\b/i.test(m.koShort || "") || m.maxPercent * 2 >= defenderHpPercent);
      const koClass = isOhko
        ? isDefense
          ? "is-danger"
          : "is-ohko"
        : is2hko
          ? isDefense
            ? "is-warn"
            : "is-2hko"
          : "";
      const moveId = toID(m.moveName);
      const isConfirmed = isDefense && confirmedMoveIds?.has(moveId);
      const isNoted = isDefense && !isConfirmed && pinnedMoveIds?.has(moveId);
      const probLabel = isConfirmed ? "100%" : isNoted ? "Note" : m.moveProbability !== undefined ? pct(m.moveProbability) : "—";
      const probClass = isConfirmed ? "is-confirmed" : isNoted ? "is-noted" : "";
      const chanceCell = isDefense ? `<td class="ps-ba-col-prob ${probClass}">${probLabel}</td>` : "";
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
          const prob = isDefense && s.moveProbability !== undefined ? ` ${pct(s.moveProbability)}` : "";
          return `${escapeHtml(s.moveName)}${prob}`;
        })
        .join(", ")}</div>`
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
    </div>`;
}

function render() {
  const root = ensurePanel();
  if (!root) return;
  const canCoverChat = syncPanelLayout(root);
  const state = activeRoomId ? battles.get(activeRoomId) : undefined;
  const badge = state ? `<span class="ps-ba-badge">${escapeHtml(state.formatName)} · T${state.turn}</span>` : "";
  const resetBtn =
    state && hasAnyRoomNotes(activeRoomId)
      ? `<button type="button" class="ps-ba-btn" data-action="reset-notes" title="Clear pinned notes for this battle">Reset</button>`
      : "";
  const header = `<div class="ps-ba-header" title="${canCoverChat ? "Click – to minimize and show game chat" : "Drag to move"}">
    <div class="ps-ba-head-left"><span class="ps-ba-title">PS Battle Assistant</span>${badge}</div>
    <div class="ps-ba-head-right">${resetBtn}<button type="button" class="ps-ba-btn" data-action="toggle-collapse" title="${collapsed ? "Expand over chat" : "Minimize to view chat"}">${collapsed ? "+" : "–"}</button></div>
  </div>`;

  if (collapsed || !state) {
    root.innerHTML = `${header}${collapsed ? "" : `<div class="ps-ba-body"><div class="ps-ba-muted">Watching for active Pokémon Showdown battle... If a battle was already open before loading/reloading the extension, refresh this tab once.</div></div>`}`;
    return;
  }

  try {
    const notesMap = getRoomNotesMap(activeRoomId);
  const myFormMap = getMyFormMap(activeRoomId);

  const activeOpp = state.oppTeam.find((p) => p.active && !p.fainted) ?? state.oppTeam[0];
  if (activeOpp && activeOpp.key !== lastActiveOppKey) {
    lastActiveOppKey = activeOpp.key;
    selectedOppKey = null;
    openPicker = null;
  }
  const selectedOppMon = state.oppTeam.find((p) => p.key === selectedOppKey) ?? activeOpp;

  const activeMy = state.myTeam.find((p) => p.active && !p.fainted);
  const activeMySpecies = activeMy?.species ?? null;
  if (activeMySpecies && activeMySpecies !== lastActiveMySpecies) {
    lastActiveMySpecies = activeMySpecies;
    selectedMyIdx = null;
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
    const candidates = setProvider.getSetsForSpecies(
      state.formatId,
      lookupSpecies,
      selectedOppMon.level,
      selectedOppMon.moves,
      selectedOppMon.species,
    );
    selectedPred = predictPokemonSets(state.gen, selectedOppMon, candidates, rawNotes);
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
          mySpecies: mySpeciesOverride,
          oppBoost: oppBoostOverride,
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
  ]
    .filter(Boolean)
    .join(" · ");
  const noticeText = [lastClearedNotice, fallbackNotice].filter(Boolean).join(" · ");

  const controlsBar = `<div class="ps-ba-controls-bar">
    <div class="ps-ba-controls">
      ${myFormHtml}
      ${noticeText ? `<span class="ps-ba-notice">${escapeHtml(noticeText)}</span>` : ""}
    </div>
    <div class="ps-ba-controls">
      <button type="button" class="ps-ba-toggle ${myTeraOverride ? "is-on" : ""}" data-action="toggle-my-tera">My Tera</button>
      <button type="button" class="ps-ba-toggle ${oppTeraOverride ? "is-on" : ""}" data-action="toggle-opp-tera">Opp Tera</button>
      <button type="button" class="ps-ba-toggle ${oppBoostOverride === 1 ? "is-on" : ""}" data-action="toggle-opp-boost" data-val="1">+1</button>
      <button type="button" class="ps-ba-toggle ${oppBoostOverride === 2 ? "is-on" : ""}" data-action="toggle-opp-boost" data-val="2">+2</button>
      <button type="button" class="ps-ba-toggle ${showRolls ? "is-on" : ""}" data-action="toggle-rolls">Rolls</button>
    </div>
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
                  ${renderCalcTable(`${oppDisplayName} (${oppHpLabel}) → ${effectiveMySpecies} (${myHpLabel})`, calc.oppMovesToMe, true, confirmedMoveIds, pinnedMoveIds, myDefHpPct)}`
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
