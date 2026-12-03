import { toID } from "@smogon/calc";
import { calculateMatchups } from "../core/damage-calc.js";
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
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const pct = (p) => `${Math.round(p * 100)}%`;

// Inject WebSocket hook into main page world at document_start.
const hookScript = document.createElement("script");
hookScript.src = extApi.runtime.getURL("page-hook.js");
hookScript.onload = () => hookScript.remove();
(document.head || document.documentElement)?.appendChild(hookScript);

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
let activeRoomId = null;
let selectedOppKey = null;
let selectedSetIndex = 0;
let collapsed = false;
let panelEl = null;

function ensurePanel() {
  if (panelEl && document.body?.contains(panelEl)) return panelEl;
  if (!document.body) return null;

  panelEl = document.createElement("aside");
  panelEl.id = "ps-battle-assistant";
  panelEl.className = "ps-ba-root";
  panelEl.addEventListener("click", (ev) => {
    const el = ev.target?.closest?.("[data-action]");
    if (!el) return;
    if (el.dataset.action === "toggle-collapse") collapsed = !collapsed;
    else if (el.dataset.action === "select-opp" && el.dataset.key) {
      selectedOppKey = el.dataset.key;
      selectedSetIndex = 0;
    } else if (el.dataset.action === "select-set" && el.dataset.idx !== undefined) {
      selectedSetIndex = Number(el.dataset.idx) || 0;
    } else if (el.dataset.action === "select-room" && el.dataset.room) {
      activeRoomId = el.dataset.room;
      selectedOppKey = null;
      selectedSetIndex = 0;
    }
    render();
  });
  document.body.appendChild(panelEl);
  return panelEl;
}

function handleRawPayload(raw) {
  let currentRoom = "battle-local";
  const grouped = new Map();

  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith(">")) {
      currentRoom = line.slice(1).trim() || currentRoom;
      continue;
    }
    if (!currentRoom.startsWith("battle-")) continue;
    const bucket = grouped.get(currentRoom) ?? [];
    bucket.push(line);
    grouped.set(currentRoom, bucket);
  }
  if (!grouped.size) return;

  for (const [roomId, roomLines] of grouped.entries()) {
    const chunk = roomLines.join("\n");
    if (chunk.includes("|init|battle") || !battles.has(roomId)) {
      battles.set(roomId, createInitialBattleState(roomId));
    }
    const state = battles.get(roomId);
    applyProtocolChunk(state, chunk);
    activeRoomId = roomId;

    if (state.formatId && !setProvider.getCachedFormat(state.formatId)) {
      settingsReady.then(() => setProvider.loadFormat(state.formatId)).then(() => render());
    }
  }
  render();
}

window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (typeof data?.payload === "string" && (data.source === "ps-assistant-ws" || data.source === "ps-assistant-sim")) {
    handleRawPayload(data.payload);
  }
});

function renderMatchupHtml(calc) {
  if (!calc) return `<div class="ps-ba-muted">Waiting for active Pokémon data...</div>`;

  const myRows = calc.myMovesToOpp
    .map(
      (m) => `<div class="ps-ba-calc-row">
        <span class="ps-ba-move-name">${escapeHtml(m.moveName)}</span>
        <span class="ps-ba-dmg ${m.maxPercent >= 100 ? "ps-ba-ohko" : m.maxPercent >= 50 ? "ps-ba-2hko" : ""}">${escapeHtml(m.desc)}</span>
      </div>`,
    )
    .join("");

  const oppRows = calc.oppMovesToMe
    .map(
      (m) => `<div class="ps-ba-calc-row">
        <span class="ps-ba-move-name">${escapeHtml(m.moveName)}${m.moveProbability !== undefined ? `<small class="ps-ba-prob">${pct(m.moveProbability)}</small>` : ""}</span>
        <span class="ps-ba-dmg ${m.maxPercent >= 100 ? "ps-ba-danger" : m.maxPercent >= 50 ? "ps-ba-warn" : ""}">${escapeHtml(m.desc)}</span>
      </div>`,
    )
    .join("");

  return `
    <div class="ps-ba-calc-meta">
      vs <strong>${escapeHtml(calc.setName)}</strong> (${pct(calc.setProbability)}) · ${escapeHtml(calc.item)} · ${escapeHtml(calc.ability)}${calc.teraType ? ` · Tera ${escapeHtml(calc.teraType)}` : ""}
    </div>
    <div class="ps-ba-calc-grid">
      <div><div class="ps-ba-subhead">Your Moves → Opp</div>${myRows || `<div class="ps-ba-muted">No player moves available</div>`}</div>
      <div><div class="ps-ba-subhead">Opp Likely Moves → You</div>${oppRows || `<div class="ps-ba-muted">No opponent attack calcs</div>`}</div>
    </div>`;
}

function render() {
  const root = ensurePanel();
  if (!root) return;
  const state = activeRoomId ? battles.get(activeRoomId) : undefined;
  const headerBadge = state ? `<span class="ps-ba-badge">${escapeHtml(state.formatName)} · T${state.turn}</span>` : "";
  const header = `<div class="ps-ba-header"><div><span class="ps-ba-title">PS Battle Assistant</span>${headerBadge}</div><button class="ps-ba-btn" data-action="toggle-collapse">${collapsed ? "+" : "–"}</button></div>`;

  if (collapsed || !state) {
    root.innerHTML = `${header}${collapsed ? "" : `<div class="ps-ba-body"><div class="ps-ba-muted">Watching for active Pokémon Showdown battle...</div></div>`}`;
    return;
  }

  const predictions = state.oppTeam.map((mon) =>
    predictPokemonSets(state.gen, mon, setProvider.getSetsForSpecies(state.formatId, mon.species, mon.level, mon.moves)),
  );
  const activeOpp = state.oppTeam.find((p) => p.active && !p.fainted) ?? state.oppTeam[0];
  const selectedPred =
    predictions.find((p) => p.pokemon.key === selectedOppKey) ??
    (activeOpp ? predictions.find((p) => p.pokemon.key === activeOpp.key) : predictions[0]);
  const myActive = state.myTeam.find((p) => p.active && !p.fainted);
  const matchups = selectedPred && myActive ? calculateMatchups(state, myActive, selectedPred, 3) : [];
  const chosenIdx = Math.min(selectedSetIndex, Math.max(0, matchups.length - 1));

  const roomTabs =
    battles.size > 1
      ? `<div class="ps-ba-rooms">${Array.from(battles.keys())
          .map((id) => `<button class="ps-ba-pill ${id === activeRoomId ? "is-active" : ""}" data-action="select-room" data-room="${escapeHtml(id)}">${escapeHtml(id.replace("battle-", ""))}</button>`)
          .join("")}</div>`
      : "";

  const oppStrip = state.oppTeam
    .map(
      (mon) => `<button class="ps-ba-mon-btn ${selectedPred?.pokemon.key === mon.key ? "is-active" : ""} ${mon.fainted ? "is-fainted" : ""}" data-action="select-opp" data-key="${escapeHtml(mon.key)}"><span>${escapeHtml(mon.species)}</span><small>${mon.fainted ? "FNT" : `${mon.hpPercent}%`}</small></button>`,
    )
    .join("");

  const setsHtml = selectedPred
    ? selectedPred.sets
        .slice(0, 4)
        .map(
          (pred, idx) => `<button class="ps-ba-set-row ${idx === chosenIdx ? "is-active" : ""}" data-action="select-set" data-idx="${idx}">
            <div class="ps-ba-set-top"><span>${escapeHtml(pred.set.name)}</span><strong>${pct(pred.probability)}</strong></div>
            <div class="ps-ba-bar"><span style="width:${Math.round(pred.probability * 100)}%"></span></div>
            <div class="ps-ba-set-meta">${escapeHtml(pred.set.items.slice(0, 2).join(" / ") || "?")} · ${escapeHtml(pred.set.abilities.slice(0, 2).join(" / ") || "?")}</div>
          </button>`,
        )
        .join("")
    : "";

  const movesChips = selectedPred
    ? selectedPred.moves
        .slice(0, 8)
        .map((m) => {
          const confirmed = selectedPred.pokemon.moves.some((om) => toID(om) === toID(m.value));
          return `<span class="ps-ba-chip ${confirmed ? "is-confirmed" : ""}">${escapeHtml(m.value)} <em>${confirmed ? "100%" : pct(m.probability)}</em></span>`;
        })
        .join("")
    : "";

  const itemChips = selectedPred
    ? selectedPred.items.slice(0, 3).map((it) => `<span class="ps-ba-chip">${escapeHtml(it.value)} <em>${pct(it.probability)}</em></span>`).join("")
    : "";

  const teraChips = selectedPred
    ? selectedPred.teraTypes.slice(0, 3).map((t) => `<span class="ps-ba-chip">Tera ${escapeHtml(t.value)} <em>${pct(t.probability)}</em></span>`).join("")
    : "";

  root.innerHTML = `${header}<div class="ps-ba-body">
    ${roomTabs}
    <div class="ps-ba-team-strip">${oppStrip || `<span class="ps-ba-muted">No opponent Pokémon revealed yet.</span>`}</div>
    ${
      selectedPred
        ? `<div class="ps-ba-section"><div class="ps-ba-subhead">Predicted Sets: ${escapeHtml(selectedPred.pokemon.species)}${selectedPred.pokemon.active ? `<span class="ps-ba-live">ACTIVE</span>` : ""}</div><div class="ps-ba-sets">${setsHtml}</div></div>
           <div class="ps-ba-section"><div class="ps-ba-subhead">Likely Moves / Items / Tera</div><div class="ps-ba-chips">${movesChips}</div><div class="ps-ba-chips">${itemChips}${teraChips}</div></div>
           <div class="ps-ba-section"><div class="ps-ba-subhead">Damage Calcs ${myActive ? `(${escapeHtml(myActive.species)})` : ""}</div>${renderMatchupHtml(matchups[chosenIdx])}</div>`
        : ""
    }
  </div>`;
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render, { once: true });
else render();
