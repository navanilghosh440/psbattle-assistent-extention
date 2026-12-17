/**
 * Flow Step 2/5 — Battle Protocol Parser (`protocol-parser.js`)
 * Turns live WebSocket lines (|switch|, |move|, |-damage|, |-boost|, etc.)
 * into per-room battle state, revealed clues, speed order, and single-hit damage rolls.
 */

import { Generations, Move, toID } from "@smogon/calc";

const emptySide = () => ({
  stealthRock: false,
  spikes: 0,
  toxicSpikes: 0,
  stickyWeb: false,
  reflect: false,
  lightScreen: false,
  auroraVeil: false,
  tailwind: false,
});

const emptyBoosts = () => ({ atk: 0, def: 0, spa: 0, spd: 0, spe: 0 });

const WEATHER_MAP = {
  sunnyday: "Sun",
  sun: "Sun",
  raindance: "Rain",
  rain: "Rain",
  sandstorm: "Sand",
  sand: "Sand",
  snow: "Snow",
  hail: "Snow",
  desolateland: "Harsh Sunshine",
  primordialsea: "Heavy Rain",
  deltastream: "Strong Winds",
};

const TERRAIN_MAP = {
  electricterrain: "Electric",
  grassyterrain: "Grassy",
  mistyterrain: "Misty",
  psychicterrain: "Psychic",
};

export function parseFormatInfo(tierOrRoom) {
  const clean = tierOrRoom.trim();
  const genMatch = clean.match(/\[Gen\s*(\d+)\]/i) ?? clean.match(/\bgen(\d+)/i);
  const gen = genMatch ? Math.min(9, Math.max(1, Number(genMatch[1]))) : 9;
  const raw = clean.startsWith("battle-") ? (clean.split("-")[1] ?? clean) : clean;
  return { gen, formatId: toID(raw) || `gen${gen}ou` };
}

export function createInitialBattleState(roomId) {
  const { gen, formatId } = parseFormatInfo(roomId);
  const sideTeams = { p1: [], p2: [] };
  return {
    roomId,
    gen,
    formatId,
    formatName: formatId,
    turn: 0,
    ended: false,
    mySide: undefined,
    oppSide: undefined,
    sideTeams,
    sides: { p1: emptySide(), p2: emptySide() },
    field: {
      gameType: formatId.includes("doubles") || formatId.includes("vgc") ? "Doubles" : "Singles",
      weather: undefined,
      terrain: undefined,
      trickRoom: false,
      wonderRoom: false,
      gravity: false,
      magicRoom: false,
      neutralizingGas: false,
    },
    myTeam: [],
    oppTeam: sideTeams.p2,
    lastActionInTurn: undefined,
    lastDirectMove: undefined,
    pendingSwitchInChecks: [],
  };
}

// ----------------------------------------------------------------------------
// Helpers: Details, Identity, HP & Stat Parsing
// ----------------------------------------------------------------------------

function parseDetails(details) {
  const parts = details.split(",").map((p) => p.trim()).filter(Boolean);
  let level = 100;
  let gender;
  for (const part of parts.slice(1)) {
    if (/^L\d+$/i.test(part)) level = Number(part.slice(1));
    else if (part === "M" || part === "F") gender = part;
  }
  return { species: parts[0] || "Unknown", level, gender };
}

function parseIdent(ident) {
  const m = ident.match(/^(p[12])([a-d])?:\s*(.+)$/);
  if (!m) return null;
  return { side: m[1], position: `${m[1]}${m[2] ?? "a"}`, nickname: m[3].trim() };
}

function parseCondition(condition) {
  const trimmed = condition.trim();
  if (trimmed.startsWith("0 fnt")) return { hpPercent: 0, fainted: true, status: "", curHp: 0 };
  const [hpPart, statusPart] = trimmed.split(/\s+/);
  const status = statusPart || "";
  const m = hpPart?.match(/^(\d+)\/(\d+)$/);
  if (!m) return { hpPercent: 100, fainted: false, status };
  const cur = Number(m[1]);
  const max = Number(m[2]) || 100;
  return {
    hpPercent: Math.max(0, Math.min(100, Math.round((cur / max) * 100))),
    fainted: cur <= 0,
    status,
    curHp: cur,
    maxHp: max,
  };
}

function findOrCreateSideMon(state, side, species, nickname, level, gender) {
  const team = state.sideTeams[side];
  const speciesId = toID(species);
  const basePrefix = species.endsWith("-*") ? toID(species.slice(0, -2)) : "";
  let mon = team.find(
    (p) =>
      (p.nickname && p.nickname === nickname && toID(p.species) === speciesId) ||
      toID(p.species) === speciesId ||
      (p.species.endsWith("-*") && toID(species.replace(/-\*$/, "")).startsWith(toID(p.species.slice(0, -2)))) ||
      (basePrefix && toID(p.species).startsWith(basePrefix)),
  );
  if (!mon) {
    mon = {
      key: `${side}_${speciesId}_${team.length}`,
      species,
      nickname,
      level,
      gender,
      hpPercent: 100,
      fainted: false,
      status: "",
      active: false,
      slot: undefined,
      boosts: emptyBoosts(),
      moves: [],
      currentStayMoves: [],
      item: undefined,
      itemRemoved: false,
      ability: undefined,
      teraType: undefined,
      terastallized: false,
      tookHazardDamageWithoutKnockOff: false,
      hasUsedMultipleMoves: false,
      hasUsedStatusMove: false,
      healedByItemThisTurn: false,
      groundedByMove: false,
      healBlocked: false,
      boostedStat: undefined,
      switchCount: 0,
      timesAttacked: 0,
      disprovedItems: [],
      disprovedAbilities: [],
      speedGreaterThan: [],
      speedLessThan: [],
      speedObservations: [],
      damageObservations: [],
    };
    team.push(mon);
  } else {
    mon.species = species;
    if (nickname) mon.nickname = nickname;
    mon.level = level;
    if (gender) mon.gender = gender;
  }
  return mon;
}

function getSideMon(state, ident) {
  const parsed = parseIdent(ident);
  if (!parsed) return undefined;
  const team = state.sideTeams[parsed.side];
  return (
    team.find((p) => p.active && p.slot === parsed.position) ??
    team.find((p) => p.active && p.nickname === parsed.nickname) ??
    team.find((p) => p.nickname === parsed.nickname)
  );
}

function syncTargetMon(state, ident, fn) {
  const parsed = parseIdent(ident);
  if (!parsed) return;
  const sideMon = getSideMon(state, ident);
  if (sideMon) fn(sideMon, true);
  if (parsed.side === state.mySide) {
    const me = state.myTeam.find((m) => m.active);
    if (me) fn(me, false);
  }
}

function applyBoostTransform(state, ident, fn) {
  syncTargetMon(state, ident, (mon) => fn(mon.boosts));
}

function applyRequestJson(state, jsonText) {
  let req;
  try {
    req = JSON.parse(jsonText);
  } catch {
    return;
  }

  const sideId = req.side?.id;
  if (sideId === "p1" || sideId === "p2") {
    state.mySide = sideId;
    state.oppSide = sideId === "p1" ? "p2" : "p1";
    state.oppTeam = state.sideTeams[state.oppSide];
  }
  if (!req.side?.pokemon) return;

  const prevBoosts = new Map(state.myTeam.map((m) => [toID(m.species), m.boosts]));
  const prevBoostedStat = new Map(state.myTeam.map((m) => [toID(m.species), m.boostedStat]));
  const prevTimesAttacked = new Map(state.myTeam.map((m) => [toID(m.species), m.timesAttacked ?? 0]));
  state.myTeam = req.side.pokemon.map((raw) => {
    const details = raw.details ?? "";
    const { species } = parseDetails(details);
    const cond = parseCondition(raw.condition ?? "100/100");
    return {
      species,
      details,
      active: Boolean(raw.active),
      fainted: cond.fainted,
      curHp: cond.curHp ?? 100,
      maxHp: cond.maxHp ?? 100,
      hpPercent: cond.hpPercent,
      status: cond.status,
      stats: raw.stats ?? { atk: 100, def: 100, spa: 100, spd: 100, spe: 100 },
      moves: raw.moves ?? [],
      item: raw.item ?? "",
      ability: raw.ability ?? raw.baseAbility ?? "",
      teraType: raw.teraType,
      terastallized: Boolean(raw.terastallized),
      boostedStat: prevBoostedStat.get(toID(species)),
      timesAttacked: prevTimesAttacked.get(toID(species)) ?? 0,
      boosts: prevBoosts.get(toID(species)) ?? emptyBoosts(),
    };
  });
}

function updateMyMonHp(mon, cond) {
  const isPctOnly = cond.maxHp === 100 && mon.maxHp && mon.maxHp !== 100;
  mon.hpPercent = cond.hpPercent;
  mon.fainted = cond.fainted;
  mon.status = cond.status;
  if (cond.fainted) {
    mon.curHp = 0;
  } else if (isPctOnly) {
    mon.curHp = Math.max(1, Math.round((cond.hpPercent / 100) * mon.maxHp));
  } else if (cond.curHp !== undefined && cond.maxHp !== undefined) {
    mon.curHp = cond.curHp;
    mon.maxHp = cond.maxHp;
  }
}

// ----------------------------------------------------------------------------
// Clue Deduction: Disproved Items, Abilities & Direct Damage / Speed Recording
// ----------------------------------------------------------------------------

const ABILITY_BYPASS_ABILITIES = new Set(["moldbreaker", "turboblaze", "teravolt", "myceliummight"]);
const ABILITY_BYPASS_MOVES = new Set(["moongeistbeam", "sunsteelstrike", "photongeyser", "menacingmoonrazemaelstrom", "searingsunrazesmash", "lightthatburnsthesky", "gmaxdrumsolo", "gmaxfireball", "gmaxhydrosnipe"]);
const GROUND_BYPASS_MOVES = new Set(["thousandarrows"]);

const UNCONDITIONAL_SWITCH_IN_ABILITIES = [
  "intimidate", "download", "moldbreaker", "turboblaze", "teravolt",
  "pressure", "unnerve", "screencleaner", "swordofruin", "beadsofruin",
  "vesselofruin", "tabletsofruin",
];
const FIRST_SWITCH_IN_ABILITIES = ["intrepidsword", "dauntlessshield", "supersweetsyrup"];

const WEATHER_SWITCH_ABILITIES = {
  drought: "Sun",
  orichalcumpulse: "Sun",
  drizzle: "Rain",
  sandstream: "Sand",
  snowwarning: "Snow",
};

const TERRAIN_SWITCH_ABILITIES = {
  electricsurge: "Electric",
  hadronengine: "Electric",
  grassysurge: "Grassy",
  mistysurge: "Misty",
  psychicsurge: "Psychic",
};

const TYPE_IMMUNITY_ABILITIES = {
  Fire: ["flashfire", "wellbakedbody"],
  Water: ["waterabsorb", "stormdrain", "dryskin"],
  Electric: ["voltabsorb", "lightningrod", "motordrive"],
  Grass: ["sapsipper"],
  Ground: ["eartheater"],
};

const STATUS_IMMUNITY_ABILITIES = {
  par: ["limber", "comatose", "purifyingsalt"],
  slp: ["insomnia", "vitalspirit", "sweetveil", "comatose", "purifyingsalt"],
  brn: ["waterveil", "waterbubble", "thermalexchange", "comatose", "purifyingsalt"],
  psn: ["immunity", "pastelveil", "comatose", "purifyingsalt"],
  tox: ["immunity", "pastelveil", "comatose", "purifyingsalt"],
  frz: ["magmaarmor", "comatose", "purifyingsalt"],
};

function disproveItem(mon, rawItem) {
  if (!mon || mon.itemRemoved) return;
  const id = toID(rawItem);
  if (id && !mon.disprovedItems.includes(id)) mon.disprovedItems.push(id);
}

function disproveAbility(mon, rawAbility) {
  if (!mon || mon.ability) return;
  const id = toID(rawAbility);
  if (id && !mon.disprovedAbilities.includes(id)) mon.disprovedAbilities.push(id);
}

function recordDamageObservation(state, parsed, targetSideMon, prevHp, cond, myActiveMon) {
  const dm = state.lastDirectMove;
  if (!dm || dm.category === "Status" || dm.side === parsed.side || !targetSideMon || targetSideMon.key === dm.actorKey) {
    return;
  }
  dm.hitCount = (dm.hitCount ?? 0) + 1;
  if (dm.hitCount > 1) {
    if (dm.obs && dm.obsOwner) {
      const idx = dm.obsOwner.damageObservations.indexOf(dm.obs);
      if (idx >= 0) dm.obsOwner.damageObservations.splice(idx, 1);
      dm.obs = null;
    }
    return;
  }
  if (cond.hpPercent >= prevHp || cond.curHp === 1 || (cond.hpPercent === 1 && !cond.fainted)) return;
  if (!state.mySide || !state.oppSide) return;

  const actorSideMon = state.sideTeams[dm.side]?.find((m) => m.key === dm.actorKey);
  const attackerIsMe = parsed.side === state.oppSide;
  const oppMon = attackerIsMe ? targetSideMon : actorSideMon;
  const myMon = attackerIsMe
    ? (state.myTeam.find((m) => m.active && (!actorSideMon || toID(m.species) === toID(actorSideMon.species))) ??
      state.myTeam.find((m) => m.active))
    : myActiveMon;
  if (!oppMon || !myMon || !myMon.maxHp || !myMon.stats?.spe) return;

  const exactHp = !attackerIsMe && myMon.maxHp > 100 && (cond.fainted || cond.maxHp === myMon.maxHp);
  const obs = {
    turn: state.turn,
    attackerSide: attackerIsMe ? "my" : "opp",
    moveName: dm.moveName,
    isCrit: Boolean(dm.isCrit),
    bypassAbility: Boolean(dm.bypassAbility),
    prevPct: prevHp,
    newPct: cond.hpPercent,
    fainted: cond.fainted,
    exactHp,
    prevCurHp: myMon.curHp,
    newCurHp: cond.fainted ? 0 : cond.curHp,
    mySnapshot: {
      species: myMon.species,
      details: myMon.details,
      curHp: myMon.curHp,
      maxHp: myMon.maxHp,
      hpPercent: myMon.hpPercent,
      status: myMon.status,
      item: myMon.item,
      ability: myMon.ability,
      teraType: myMon.teraType,
      terastallized: myMon.terastallized,
      boostedStat: myMon.boostedStat,
      timesAttacked: myMon.timesAttacked ?? 0,
      boosts: { ...myMon.boosts },
      stats: { ...myMon.stats },
    },
    oppSnapshot: {
      species: oppMon.species,
      level: oppMon.level,
      hpPercent: oppMon.hpPercent,
      status: oppMon.status,
      item: oppMon.item,
      itemRemoved: oppMon.itemRemoved,
      ability: oppMon.ability,
      teraType: oppMon.teraType,
      terastallized: oppMon.terastallized,
      boostedStat: oppMon.boostedStat,
      timesAttacked: oppMon.timesAttacked ?? 0,
      boosts: { ...oppMon.boosts },
    },
    field: { ...state.field },
    mySideCond: { ...state.sides[state.mySide] },
    oppSideCond: { ...state.sides[state.oppSide] },
  };
  oppMon.damageObservations.push(obs);
  if (oppMon.damageObservations.length > 8) oppMon.damageObservations.shift();
  dm.obs = obs;
  dm.obsOwner = oppMon;
}

function finalizeSwitchInChecks(state) {
  if (!state.pendingSwitchInChecks?.length) return;
  const checks = state.pendingSwitchInChecks;
  state.pendingSwitchInChecks = [];
  for (const check of checks) {
    const mon = state.sideTeams[check.side]?.find((m) => m.key === check.monKey);
    if (!mon || mon.fainted) continue;
    if (!mon.itemRemoved && toID(mon.item) !== "airballoon") disproveItem(mon, "airballoon");
    if (state.field.neutralizingGas) continue;
    const oppSide = check.side === "p1" ? "p2" : "p1";
    const oppActive = state.sideTeams[oppSide]?.find((m) => m.active && !m.fainted);
    for (const ab of UNCONDITIONAL_SWITCH_IN_ABILITIES) {
      if ((ab === "intimidate" || ab === "download") && !oppActive) continue;
      if (toID(mon.ability) !== ab) disproveAbility(mon, ab);
    }
    if (oppActive && !oppActive.itemRemoved && toID(mon.ability) !== "frisk") {
      disproveAbility(mon, "frisk");
    }
    if (mon.switchCount <= 1) {
      for (const ab of FIRST_SWITCH_IN_ABILITIES) {
        if (toID(mon.ability) !== ab) disproveAbility(mon, ab);
      }
    }
    for (const [ab, weather] of Object.entries(WEATHER_SWITCH_ABILITIES)) {
      if (check.hadWeather !== weather && toID(mon.ability) !== ab) disproveAbility(mon, ab);
    }
    for (const [ab, terrain] of Object.entries(TERRAIN_SWITCH_ABILITIES)) {
      if (check.hadTerrain !== terrain && toID(mon.ability) !== ab) disproveAbility(mon, ab);
    }
  }
}

function getMoveInfo(genNum, moveName) {
  try {
    const m = new Move(Generations.get(genNum), moveName);
    return { priority: m.priority ?? 0, category: m.category ?? "", type: m.type ?? "" };
  } catch {
    return { priority: 0, category: "", type: "" };
  }
}

function setSideCondition(side, effect, active) {
  const id = toID(effect.replace(/^move:\s*/i, ""));
  if (id === "stealthrock") side.stealthRock = active;
  else if (id === "spikes") side.spikes = active ? Math.min(3, side.spikes + 1) : 0;
  else if (id === "toxicspikes") side.toxicSpikes = active ? Math.min(2, side.toxicSpikes + 1) : 0;
  else if (id === "stickyweb") side.stickyWeb = active;
  else if (id === "reflect") side.reflect = active;
  else if (id === "lightscreen") side.lightScreen = active;
  else if (id === "auroraveil") side.auroraVeil = active;
  else if (id === "tailwind") side.tailwind = active;
}

const fromTag = (parts) => parts.find((p) => p.startsWith("[from] "))?.slice(7).trim() ?? "";
const ofTag = (parts) => parts.find((p) => p.startsWith("[of] "))?.slice(5).trim() ?? "";

function recordFromTags(state, parts, fallbackIdent) {
  const from = fromTag(parts);
  if (!from) return;
  const targetIdent = ofTag(parts) || fallbackIdent;
  const mon = targetIdent ? getSideMon(state, targetIdent) : undefined;
  if (!mon) return;
  if (from.startsWith("ability: ")) {
    const ab = from.slice(9).trim();
    mon.ability = ab;
    if (toID(ab) === "neutralizinggas") state.field.neutralizingGas = true;
  } else if (from.startsWith("item: ")) {
    mon.item = from.slice(6).trim();
  }
}

// ----------------------------------------------------------------------------
// Main Protocol Line Dispatcher
// ----------------------------------------------------------------------------

export function applyProtocolLine(state, line) {
  if (!line.startsWith("|")) return;
  const parts = line.slice(1).split("|");
  const cmd = parts[0];

  switch (cmd) {
    case "tier": {
      const { gen, formatId } = parseFormatInfo(parts[1] ?? "");
      state.gen = gen;
      state.formatId = formatId;
      state.formatName = (parts[1] ?? "").trim() || formatId;
      state.field.gameType = formatId.includes("doubles") || formatId.includes("vgc") ? "Doubles" : "Singles";
      return;
    }
    case "gametype": {
      const gt = toID(parts[1]);
      if (gt === "doubles" || gt === "singles") state.field.gameType = gt === "doubles" ? "Doubles" : "Singles";
      return;
    }
    case "request":
      if (parts[1]) applyRequestJson(state, parts.slice(1).join("|"));
      return;
    case "poke": {
      const side = parts[1];
      if ((side === "p1" || side === "p2") && parts[2]) {
        const entry = parseDetails(parts[2]);
        findOrCreateSideMon(state, side, entry.species, entry.species, entry.level, entry.gender);
      }
      return;
    }
    case "turn": {
      finalizeSwitchInChecks(state);
      const n = Number(parts[1]);
      if (!Number.isNaN(n)) state.turn = n;
      state.lastActionInTurn = undefined;
      state.lastDirectMove = undefined;
      for (const side of ["p1", "p2"]) {
        for (const m of state.sideTeams[side]) m.healedByItemThisTurn = false;
      }
      return;
    }
    case "win":
    case "tie": {
      state.ended = true;
      return;
    }
    case "upkeep": {
      finalizeSwitchInChecks(state);
      state.lastDirectMove = undefined;
      if (!state.field.magicRoom) {
        for (const side of ["p1", "p2"]) {
          for (const m of state.sideTeams[side]) {
            if (m.active && !m.fainted && m.hpPercent < 100 && !m.itemRemoved && !m.healBlocked && !m.healedByItemThisTurn) {
              disproveItem(m, "leftovers");
              disproveItem(m, "blacksludge");
            }
          }
        }
      }
      return;
    }
    case "switch":
    case "drag":
    case "replace": {
      finalizeSwitchInChecks(state);
      state.lastDirectMove = undefined;
      const parsed = parseIdent(parts[1] ?? "");
      if (!parsed) return;
      const { species, level, gender } = parseDetails(parts[2] ?? "");
      const cond = parseCondition(parts[3] ?? "100/100");

      for (const mon of state.sideTeams[parsed.side]) {
        if (mon.slot === parsed.position) {
          if (toID(mon.ability) === "neutralizinggas") state.field.neutralizingGas = false;
          mon.active = false;
          mon.boosts = emptyBoosts();
          mon.currentStayMoves = [];
          mon.groundedByMove = false;
          mon.healBlocked = false;
          mon.boostedStat = undefined;
        }
      }
      const sideMon = findOrCreateSideMon(state, parsed.side, species, parsed.nickname, level, gender);
      Object.assign(sideMon, {
        active: true,
        slot: parsed.position,
        hpPercent: cond.hpPercent,
        fainted: cond.fainted,
        status: cond.status,
        boosts: emptyBoosts(),
        currentStayMoves: [],
        groundedByMove: false,
        healBlocked: false,
        healedByItemThisTurn: false,
        boostedStat: undefined,
        switchCount: (sideMon.switchCount ?? 0) + 1,
      });
      state.pendingSwitchInChecks.push({
        side: parsed.side,
        monKey: sideMon.key,
        hadWeather: state.field.weather,
        hadTerrain: state.field.terrain,
      });

      if (parsed.side === state.mySide) {
        for (const mon of state.myTeam) {
          if (toID(mon.species) === toID(species)) {
            mon.active = true;
            mon.boosts = emptyBoosts();
            mon.boostedStat = undefined;
            updateMyMonHp(mon, cond);
          } else {
            mon.active = false;
            mon.boostedStat = undefined;
          }
        }
      }
      return;
    }
    case "detailschange":
    case "formechange": {
      const parsed = parseIdent(parts[1] ?? "");
      const mon = getSideMon(state, parts[1] ?? "");
      if (mon && parts[2]) {
        const nextDetails = parseDetails(parts[2]);
        Object.assign(mon, nextDetails);
        if (parsed?.side === state.mySide) {
          const me = state.myTeam.find((m) => m.active);
          if (me) Object.assign(me, { species: nextDetails.species, details: parts[2], statsNeedRefresh: true });
        }
      }
      return;
    }
    case "move": {
      finalizeSwitchInChecks(state);
      const parsed = parseIdent(parts[1] ?? "");
      const moveName = parts[2] ?? "";
      if (!parsed || !moveName) return;

      const from = fromTag(parts.slice(3));
      const isCalledMove = from.startsWith("move:");
      const moveInfo = getMoveInfo(state.gen, moveName);
      const actor = getSideMon(state, parts[1] ?? "");
      if (actor) {
        const moveId = toID(moveName);
        if (!actor.moves.some((m) => toID(m) === moveId)) actor.moves.push(moveName);
        if (!isCalledMove && !actor.itemRemoved) {
          if (!actor.currentStayMoves.some((m) => toID(m) === moveId)) {
            actor.currentStayMoves.push(moveName);
          }
          if (actor.currentStayMoves.length >= 2) {
            actor.hasUsedMultipleMoves = true;
            for (const c of ["choiceband", "choicespecs", "choicescarf"]) disproveItem(actor, c);
          }
          if (moveInfo.category === "Status") {
            actor.hasUsedStatusMove = true;
            disproveItem(actor, "assaultvest");
          }
        }
      }

      const actorAbilityId = toID(actor?.ability);
      state.lastDirectMove = {
        side: parsed.side,
        actorKey: actor?.key,
        moveName,
        moveId: toID(moveName),
        type: moveInfo.type,
        category: moveInfo.category,
        bypassAbility: ABILITY_BYPASS_ABILITIES.has(actorAbilityId) || ABILITY_BYPASS_MOVES.has(toID(moveName)),
        bypassGround: GROUND_BYPASS_MOVES.has(toID(moveName)),
        isCrit: false,
        hitCount: 0,
        obs: null,
        obsOwner: null,
      };

      const myActive = state.myTeam.find((m) => m.active);
      const priority = moveInfo.priority;
      const cleanSpeedContext =
        priority === 0 &&
        !state.field.trickRoom &&
        !state.sides.p1.tailwind &&
        !state.sides.p2.tailwind &&
        myActive &&
        myActive.boosts.spe === 0 &&
        myActive.status !== "par" &&
        toID(myActive.item) !== "choicescarf";

      if (cleanSpeedContext && state.lastActionInTurn) {
        const mySpe = myActive.stats.spe;
        if (parsed.side === state.oppSide && state.lastActionInTurn.side === state.mySide) {
          if (actor && !actor.speedLessThan.includes(mySpe)) actor.speedLessThan.push(mySpe);
        } else if (parsed.side === state.mySide && state.lastActionInTurn.side === state.oppSide) {
          const opp = state.oppTeam.find((m) => m.active);
          if (opp && !opp.speedGreaterThan.includes(mySpe)) opp.speedGreaterThan.push(mySpe);
        }
      }
      if (priority === 0 && !state.field.trickRoom && myActive && state.lastActionInTurn && state.mySide && state.oppSide) {
        let myEffSpe = myActive.stats.spe;
        const b = myActive.boosts?.spe ?? 0;
        if (b > 0) myEffSpe = Math.floor((myEffSpe * (2 + b)) / 2);
        else if (b < 0) myEffSpe = Math.floor((myEffSpe * 2) / (2 - b));
        if (myActive.boostedStat === "spe") myEffSpe = Math.floor(myEffSpe * 1.5);
        if (toID(myActive.item) === "choicescarf") myEffSpe = Math.floor(myEffSpe * 1.5);
        if (state.sides[state.mySide]?.tailwind) myEffSpe *= 2;
        if (myActive.status === "par" && toID(myActive.ability) !== "quickfeet") {
          myEffSpe = Math.floor(myEffSpe * (state.gen >= 7 ? 0.5 : 0.25));
        }
        const opp = parsed.side === state.oppSide ? actor : state.oppTeam.find((m) => m.active);
        const relation =
          parsed.side === state.oppSide && state.lastActionInTurn.side === state.mySide
            ? "lt"
            : parsed.side === state.mySide && state.lastActionInTurn.side === state.oppSide
              ? "gt"
              : null;
        if (opp && relation) {
          opp.speedObservations.push({
            relation,
            targetSpe: myEffSpe,
            oppBoostSpe: opp.boosts?.spe ?? 0,
            oppPar: opp.status === "par",
            oppTailwind: Boolean(state.sides[state.oppSide]?.tailwind),
            oppBoostedSpe: opp.boostedStat === "spe",
          });
          if (opp.speedObservations.length > 8) opp.speedObservations.shift();
        }
      }
      state.lastActionInTurn = priority === 0 ? { side: parsed.side } : undefined;
      return;
    }
    case "-crit": {
      if (state.lastDirectMove) {
        state.lastDirectMove.isCrit = true;
        if (state.lastDirectMove.obs) state.lastDirectMove.obs.isCrit = true;
      }
      return;
    }
    case "-damage":
    case "-heal":
    case "-sethp": {
      const parsed = parseIdent(parts[1] ?? "");
      if (!parsed) return;
      const cond = parseCondition(parts[2] ?? "");
      const from = fromTag(parts.slice(3));

      const sideMon = getSideMon(state, parts[1] ?? "");
      const me = parsed.side === state.mySide ? state.myTeam.find((m) => m.active) : undefined;
      if (cmd === "-damage" && !from && sideMon) {
        recordDamageObservation(state, parsed, sideMon, sideMon.hpPercent, cond, me);
      }
      if (sideMon) {
        const prevHp = sideMon.hpPercent;
        Object.assign(sideMon, { hpPercent: cond.hpPercent, fainted: cond.fainted, status: cond.status });
        if (from.startsWith("item: ")) {
          recordFromTags(state, parts.slice(3), parts[1]);
          if (cmd === "-heal") sideMon.healedByItemThisTurn = true;
        }
        if (cmd === "-damage") {
          if (from === "Stealth Rock" || from === "Spikes") {
            if (!sideMon.itemRemoved) {
              sideMon.tookHazardDamageWithoutKnockOff = true;
              disproveItem(sideMon, "heavydutyboots");
            }
            disproveAbility(sideMon, "magicguard");
            if (from === "Spikes" && !state.field.gravity && !sideMon.groundedByMove && toID(sideMon.item) !== "ironball") {
              disproveAbility(sideMon, "levitate");
            }
          } else if (from === "brn" || from === "psn" || from === "tox" || from === "item: Life Orb") {
            disproveAbility(sideMon, "magicguard");
          } else if (from === "Recoil") {
            disproveAbility(sideMon, "magicguard");
            disproveAbility(sideMon, "rockhead");
          } else if (from === "Sandstorm") {
            for (const ab of ["magicguard", "overcoat", "sandveil", "sandrush", "sandforce"]) disproveAbility(sideMon, ab);
          } else if (from === "Hail" || from === "Snow") {
            for (const ab of ["magicguard", "overcoat", "icebody", "snowcloak"]) disproveAbility(sideMon, ab);
          } else if (!from && state.lastDirectMove && state.lastDirectMove.side !== parsed.side && cond.hpPercent < prevHp) {
            const dm = state.lastDirectMove;
            if (!dm.bypassAbility && !state.field.neutralizingGas) {
              for (const ab of TYPE_IMMUNITY_ABILITIES[dm.type] ?? []) disproveAbility(sideMon, ab);
              if (dm.type === "Ground" && !dm.bypassGround && !state.field.gravity && !sideMon.groundedByMove && toID(sideMon.item) !== "ironball" && toID(sideMon.item) !== "ringtarget") {
                disproveAbility(sideMon, "levitate");
              }
              if (prevHp === 100 && cond.fainted) disproveAbility(sideMon, "sturdy");
            }
          }
          if (!from && state.lastDirectMove && state.lastDirectMove.category !== "Status" && sideMon?.key !== state.lastDirectMove.actorKey) {
            syncTargetMon(state, parts[1] ?? "", (mon) => {
              mon.timesAttacked = Math.min(6, (mon.timesAttacked ?? 0) + 1);
            });
          }
        }
      }
      if (me) updateMyMonHp(me, cond);
      return;
    }
    case "-status": {
      const statusCode = parts[2] ?? "";
      syncTargetMon(state, parts[1] ?? "", (mon, isSide) => {
        mon.status = statusCode;
        if (!isSide) return;
        const from = fromTag(parts.slice(3));
        if (from.startsWith("item: ")) recordFromTags(state, parts.slice(3), parts[1]);
        if (!state.field.neutralizingGas && !state.lastDirectMove?.bypassAbility) {
          for (const ab of STATUS_IMMUNITY_ABILITIES[statusCode] ?? []) disproveAbility(mon, ab);
        }
      });
      return;
    }
    case "-curestatus":
      syncTargetMon(state, parts[1] ?? "", (mon) => {
        mon.status = "";
      });
      return;
    case "-cureteam": {
      const parsed = parseIdent(parts[1] ?? "");
      const side = parsed?.side ?? ((parts[1] === "p1" || parts[1] === "p2") ? parts[1] : null);
      if (!side) return;
      for (const m of state.sideTeams[side]) m.status = "";
      if (side === state.mySide) {
        for (const m of state.myTeam) m.status = "";
      }
      return;
    }
    case "-boost":
    case "-unboost": {
      const stat = parts[2];
      if (!parseIdent(parts[1] ?? "") || !(stat in emptyBoosts())) return;
      const delta = Number(parts[3] ?? 1) * (cmd === "-boost" ? 1 : -1);
      const sideMon = getSideMon(state, parts[1] ?? "");
      applyBoostTransform(state, parts[1] ?? "", (boosts) => {
        boosts[stat] = Math.max(-6, Math.min(6, boosts[stat] + delta));
      });
      if (cmd === "-unboost") {
        recordFromTags(state, parts.slice(3));
        const from = fromTag(parts.slice(3));
        if (sideMon && from && !state.field.neutralizingGas && !state.lastDirectMove?.bypassAbility) {
          for (const ab of ["clearbody", "whitesmoke", "fullmetalbody"]) disproveAbility(sideMon, ab);
          if (stat === "atk") disproveAbility(sideMon, "hypercutter");
          if (stat === "def") disproveAbility(sideMon, "bigpecks");
        }
      }
      return;
    }
    case "-setboost": {
      const parsed = parseIdent(parts[1] ?? "");
      const stat = parts[2];
      if (!parsed || !(stat in emptyBoosts())) return;
      const stage = Math.max(-6, Math.min(6, Number(parts[3] ?? 0)));
      applyBoostTransform(state, parts[1] ?? "", (boosts) => {
        boosts[stat] = stage;
      });
      return;
    }
    case "-clearboost":
    case "-clearpositiveboost":
    case "-clearnegativeboost":
    case "-restoreboost":
    case "-invertboost": {
      applyBoostTransform(state, parts[1] ?? "", (boosts) => {
        for (const stat of Object.keys(emptyBoosts())) {
          if (cmd === "-clearboost") boosts[stat] = 0;
          else if (cmd === "-clearpositiveboost" && boosts[stat] > 0) boosts[stat] = 0;
          else if ((cmd === "-clearnegativeboost" || cmd === "-restoreboost") && boosts[stat] < 0) boosts[stat] = 0;
          else if (cmd === "-invertboost") boosts[stat] = boosts[stat] ? -boosts[stat] : 0;
        }
      });
      return;
    }
    case "-copyboost": {
      const srcMon = getSideMon(state, parts[2] ?? "");
      if (!srcMon) return;
      const snapshot = { ...srcMon.boosts };
      applyBoostTransform(state, parts[1] ?? "", (boosts) => Object.assign(boosts, snapshot));
      return;
    }
    case "-swapboost": {
      const targetIdent = parts[1] ?? "";
      const sourceIdent = parts[2] ?? "";
      const targetMon = getSideMon(state, targetIdent);
      const sourceMon = getSideMon(state, sourceIdent);
      if (!targetMon || !sourceMon) return;
      const stats = parts[3] && !parts[3].startsWith("[")
        ? parts[3].split(",").map((s) => s.trim()).filter((s) => s in emptyBoosts())
        : Object.keys(emptyBoosts());
      const targetSnap = { ...targetMon.boosts };
      const sourceSnap = { ...sourceMon.boosts };
      applyBoostTransform(state, targetIdent, (boosts) => {
        for (const s of stats) boosts[s] = sourceSnap[s] ?? 0;
      });
      applyBoostTransform(state, sourceIdent, (boosts) => {
        for (const s of stats) boosts[s] = targetSnap[s] ?? 0;
      });
      return;
    }
    case "-clearallboost":
      for (const m of state.sideTeams.p1) m.boosts = emptyBoosts();
      for (const m of state.sideTeams.p2) m.boosts = emptyBoosts();
      for (const m of state.myTeam) m.boosts = emptyBoosts();
      return;
    case "-item": {
      syncTargetMon(state, parts[1] ?? "", (mon, isSide) => {
        if (!parts[2]) return;
        mon.item = parts[2].trim();
        if (isSide) {
          mon.itemRemoved = false;
          mon.currentStayMoves = [];
        }
      });
      return;
    }
    case "-enditem": {
      syncTargetMon(state, parts[1] ?? "", (mon, isSide) => {
        if (isSide) {
          if (parts[2] && !mon.item) mon.item = parts[2].trim();
          mon.itemRemoved = true;
          mon.currentStayMoves = [];
        } else {
          mon.item = "";
        }
      });
      return;
    }
    case "-ability": {
      syncTargetMon(state, parts[1] ?? "", (mon) => {
        if (!parts[2]) return;
        mon.ability = parts[2].trim();
        if (toID(mon.ability) === "neutralizinggas") state.field.neutralizingGas = true;
      });
      return;
    }
    case "-mega": {
      const mon = getSideMon(state, parts[1] ?? "");
      const stone = parts[3]?.trim();
      if (mon && stone) {
        mon.item = stone;
        mon.itemRemoved = false;
      }
      return;
    }
    case "-primal": {
      const mon = getSideMon(state, parts[1] ?? "");
      const orb = parts[2]?.trim() || (toID(mon?.species).startsWith("kyogre") ? "Blue Orb" : toID(mon?.species).startsWith("groudon") ? "Red Orb" : "");
      if (mon && orb) {
        mon.item = orb;
        mon.itemRemoved = false;
      }
      return;
    }
    case "-terastallize":
      syncTargetMon(state, parts[1] ?? "", (mon) => {
        Object.assign(mon, { teraType: parts[2]?.trim() || mon.teraType, terastallized: true });
      });
      return;
    case "-weather":
      state.field.weather = parts[1] === "none" ? undefined : WEATHER_MAP[toID(parts[1])];
      recordFromTags(state, parts.slice(2));
      return;
    case "-fieldstart":
    case "-fieldend": {
      const id = toID((parts[1] ?? "").replace(/^move:\s*/i, ""));
      const on = cmd === "-fieldstart";
      if (TERRAIN_MAP[id]) state.field.terrain = on ? TERRAIN_MAP[id] : undefined;
      if (id === "trickroom") state.field.trickRoom = on;
      if (id === "wonderroom") state.field.wonderRoom = on;
      if (id === "gravity") state.field.gravity = on;
      if (id === "magicroom") state.field.magicRoom = on;
      if (on) recordFromTags(state, parts.slice(2));
      return;
    }
    case "-start":
    case "-activate": {
      const parsed = parseIdent(parts[1] ?? "");
      const mon = parts[1] ? getSideMon(state, parts[1]) : undefined;
      const effect = toID((parts[2] ?? "").replace(/^move:\s*/i, ""));
      const paradoxMatch = effect.match(/^(protosynthesis|quarkdrive)(atk|def|spa|spd|spe)$/);
      if (mon) {
        if (effect === "smackdown" || effect === "ingrain") mon.groundedByMove = true;
        if (effect === "healblock") mon.healBlocked = true;
        if (effect === "confusion" && !state.field.neutralizingGas) disproveAbility(mon, "owntempo");
        if (effect === "stickyweb") {
          disproveItem(mon, "heavydutyboots");
          if (!state.field.gravity && !mon.groundedByMove) disproveAbility(mon, "levitate");
        }
        if (paradoxMatch) {
          mon.ability = paradoxMatch[1] === "protosynthesis" ? "Protosynthesis" : "Quark Drive";
          mon.boostedStat = paradoxMatch[2];
        }
        if (effect === "quickclaw" || effect === "custapberry" || effect === "quash" || effect === "afteryou") {
          state.lastActionInTurn = undefined;
        }
      }
      if (parsed?.side === state.mySide && paradoxMatch) {
        const me = state.myTeam.find((m) => m.active);
        if (me) me.boostedStat = paradoxMatch[2];
      }
      recordFromTags(state, parts.slice(2), parts[1]);
      return;
    }
    case "-end": {
      const effect = toID((parts[2] ?? "").replace(/^(move|ability):\s*/i, ""));
      syncTargetMon(state, parts[1] ?? "", (mon, isSide) => {
        if (isSide && effect === "healblock") mon.healBlocked = false;
        if (effect === "protosynthesis" || effect === "quarkdrive") mon.boostedStat = undefined;
      });
      if (effect === "neutralizinggas") state.field.neutralizingGas = false;
      return;
    }
    case "-sidestart":
    case "-sideend": {
      const side = parts[1]?.slice(0, 2);
      if ((side === "p1" || side === "p2") && parts[2]) setSideCondition(state.sides[side], parts[2], cmd === "-sidestart");
      return;
    }
    case "faint":
      syncTargetMon(state, parts[1] ?? "", (mon, isSide) => {
        if (isSide && toID(mon.ability) === "neutralizinggas") state.field.neutralizingGas = false;
        Object.assign(mon, { hpPercent: 0, fainted: true, active: false });
      });
      return;
    default: {
      recordFromTags(state, parts.slice(1), parts[1]);
    }
  }
}

export function applyProtocolChunk(state, chunk) {
  for (const line of chunk.split(/\r?\n/)) {
    if (line.startsWith("|")) applyProtocolLine(state, line);
  }
}
