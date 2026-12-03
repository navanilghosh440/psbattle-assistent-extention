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
  return {
    roomId,
    gen,
    formatId,
    formatName: formatId,
    turn: 0,
    mySide: undefined,
    oppSide: undefined,
    // Buffered per side until |request| tells us which side we control.
    pendingPokes: { p1: [], p2: [] },
    sides: { p1: emptySide(), p2: emptySide() },
    field: {
      gameType: formatId.includes("doubles") || formatId.includes("vgc") ? "Doubles" : "Singles",
      weather: undefined,
      terrain: undefined,
      trickRoom: false,
    },
    myTeam: [],
    oppTeam: [],
    lastActionInTurn: undefined,
  };
}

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

function findOrCreateOpp(state, species, nickname, level, gender) {
  const speciesId = toID(species);
  const basePrefix = species.endsWith("-*") ? toID(species.slice(0, -2)) : "";
  let mon = state.oppTeam.find(
    (p) =>
      (p.nickname && p.nickname === nickname && toID(p.species) === speciesId) ||
      toID(p.species) === speciesId ||
      (p.species.endsWith("-*") && toID(species.replace(/-\*$/, "")).startsWith(toID(p.species.slice(0, -2)))) ||
      (basePrefix && toID(p.species).startsWith(basePrefix)),
  );
  if (!mon) {
    mon = {
      key: `${speciesId}_${state.oppTeam.length}`,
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
      item: undefined,
      itemRemoved: false,
      ability: undefined,
      teraType: undefined,
      terastallized: false,
      tookHazardDamageWithoutKnockOff: false,
      hasUsedMultipleMoves: false,
      speedGreaterThan: [],
      speedLessThan: [],
    };
    state.oppTeam.push(mon);
  } else {
    mon.species = species;
    if (nickname) mon.nickname = nickname;
    mon.level = level;
    if (gender) mon.gender = gender;
  }
  return mon;
}

function getOpp(state, ident) {
  const parsed = parseIdent(ident);
  if (!parsed || parsed.side !== state.oppSide) return undefined;
  return (
    state.oppTeam.find((p) => p.active && p.slot === parsed.position) ??
    state.oppTeam.find((p) => p.active && p.nickname === parsed.nickname) ??
    state.oppTeam.find((p) => p.nickname === parsed.nickname)
  );
}

function flushPendingPokes(state) {
  if (!state.oppSide) return;
  for (const entry of state.pendingPokes[state.oppSide]) {
    findOrCreateOpp(state, entry.species, entry.species, entry.level, entry.gender);
  }
  state.pendingPokes.p1 = [];
  state.pendingPokes.p2 = [];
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
    flushPendingPokes(state);
  }
  if (!req.side?.pokemon) return;

  const prevBoosts = new Map(state.myTeam.map((m) => [toID(m.species), m.boosts]));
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
      boosts: prevBoosts.get(toID(species)) ?? emptyBoosts(),
    };
  });
}

function getMovePriority(genNum, moveName) {
  try {
    return new Move(Generations.get(genNum), moveName).priority ?? 0;
  } catch {
    return 0;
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
        if (!state.oppSide) state.pendingPokes[side].push(entry);
        else if (side === state.oppSide) findOrCreateOpp(state, entry.species, entry.species, entry.level, entry.gender);
      }
      return;
    }
    case "turn": {
      const n = Number(parts[1]);
      if (!Number.isNaN(n)) state.turn = n;
      state.lastActionInTurn = undefined;
      return;
    }
    case "switch":
    case "drag":
    case "replace": {
      const parsed = parseIdent(parts[1] ?? "");
      if (!parsed) return;
      const { species, level, gender } = parseDetails(parts[2] ?? "");
      const cond = parseCondition(parts[3] ?? "100/100");
      if (parsed.side === (state.oppSide ?? "p2")) {
        for (const mon of state.oppTeam) {
          if (mon.slot === parsed.position) {
            mon.active = false;
            mon.boosts = emptyBoosts();
          }
        }
        const opp = findOrCreateOpp(state, species, parsed.nickname, level, gender);
        Object.assign(opp, { active: true, slot: parsed.position, hpPercent: cond.hpPercent, fainted: cond.fainted, status: cond.status, boosts: emptyBoosts() });
      } else if (parsed.side === state.mySide) {
        for (const mon of state.myTeam) {
          if (toID(mon.species) === toID(species)) {
            Object.assign(mon, { active: true, hpPercent: cond.hpPercent, fainted: cond.fainted, status: cond.status, boosts: emptyBoosts() });
          } else {
            mon.active = false;
          }
        }
      }
      return;
    }
    case "detailschange":
    case "formechange": {
      const opp = getOpp(state, parts[1] ?? "");
      if (opp && parts[2]) Object.assign(opp, parseDetails(parts[2]));
      return;
    }
    case "move": {
      const parsed = parseIdent(parts[1] ?? "");
      const moveName = parts[2] ?? "";
      if (!parsed || !moveName) return;

      if (parsed.side === state.oppSide) {
        const opp = getOpp(state, parts[1] ?? "");
        if (opp) {
          if (!opp.moves.some((m) => toID(m) === toID(moveName))) opp.moves.push(moveName);
          if (opp.moves.length >= 2) opp.hasUsedMultipleMoves = true;
        }
      }

      const myActive = state.myTeam.find((m) => m.active);
      const priority = getMovePriority(state.gen, moveName);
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
          const opp = getOpp(state, parts[1] ?? "");
          if (opp && !opp.speedLessThan.includes(mySpe)) opp.speedLessThan.push(mySpe);
        } else if (parsed.side === state.mySide && state.lastActionInTurn.side === state.oppSide) {
          const opp = state.oppTeam.find((m) => m.active);
          if (opp && !opp.speedGreaterThan.includes(mySpe)) opp.speedGreaterThan.push(mySpe);
        }
      }
      state.lastActionInTurn = priority === 0 ? { side: parsed.side } : undefined;
      return;
    }
    case "-damage":
    case "-heal": {
      const parsed = parseIdent(parts[1] ?? "");
      if (!parsed) return;
      const cond = parseCondition(parts[2] ?? "");
      const from = fromTag(parts.slice(3));
      if (parsed.side === state.oppSide) {
        const opp = getOpp(state, parts[1] ?? "");
        if (!opp) return;
        Object.assign(opp, { hpPercent: cond.hpPercent, fainted: cond.fainted, status: cond.status });
        if (from.startsWith("item: ")) opp.item = from.slice(6).trim();
        else if (cmd === "-damage" && !opp.itemRemoved && (from === "Stealth Rock" || from === "Spikes")) {
          opp.tookHazardDamageWithoutKnockOff = true;
        }
      } else if (parsed.side === state.mySide) {
        const me = state.myTeam.find((m) => m.active);
        if (me) Object.assign(me, { hpPercent: cond.hpPercent, fainted: cond.fainted, status: cond.status, ...(cond.curHp !== undefined ? { curHp: cond.curHp } : {}), ...(cond.maxHp !== undefined ? { maxHp: cond.maxHp } : {}) });
      }
      return;
    }
    case "-status": {
      const opp = getOpp(state, parts[1] ?? "");
      if (opp) opp.status = parts[2] ?? "";
      return;
    }
    case "-curestatus": {
      const opp = getOpp(state, parts[1] ?? "");
      if (opp) opp.status = "";
      return;
    }
    case "-boost":
    case "-unboost": {
      const parsed = parseIdent(parts[1] ?? "");
      const stat = parts[2];
      if (!parsed || !(stat in emptyBoosts())) return;
      const delta = Number(parts[3] ?? 1) * (cmd === "-boost" ? 1 : -1);
      const target = parsed.side === state.oppSide ? getOpp(state, parts[1] ?? "") : state.myTeam.find((m) => m.active);
      if (target) target.boosts[stat] = Math.max(-6, Math.min(6, target.boosts[stat] + delta));
      return;
    }
    case "-clearallboost":
      for (const m of state.oppTeam) m.boosts = emptyBoosts();
      for (const m of state.myTeam) m.boosts = emptyBoosts();
      return;
    case "-item": {
      const opp = getOpp(state, parts[1] ?? "");
      if (opp && parts[2]) Object.assign(opp, { item: parts[2].trim(), itemRemoved: false });
      return;
    }
    case "-enditem": {
      const opp = getOpp(state, parts[1] ?? "");
      if (opp) {
        if (parts[2] && !opp.item) opp.item = parts[2].trim();
        opp.itemRemoved = true;
      }
      return;
    }
    case "-ability": {
      const opp = getOpp(state, parts[1] ?? "");
      if (opp && parts[2]) opp.ability = parts[2].trim();
      return;
    }
    case "-terastallize": {
      const opp = getOpp(state, parts[1] ?? "");
      if (opp && parts[2]) Object.assign(opp, { teraType: parts[2].trim(), terastallized: true });
      const parsed = parseIdent(parts[1] ?? "");
      if (parsed?.side === state.mySide) {
        const me = state.myTeam.find((m) => m.active);
        if (me) Object.assign(me, { teraType: parts[2]?.trim() || me.teraType, terastallized: true });
      }
      return;
    }
    case "-weather":
      state.field.weather = parts[1] === "none" ? undefined : WEATHER_MAP[toID(parts[1])];
      return;
    case "-fieldstart":
    case "-fieldend": {
      const id = toID((parts[1] ?? "").replace(/^move:\s*/i, ""));
      const on = cmd === "-fieldstart";
      if (TERRAIN_MAP[id]) state.field.terrain = on ? TERRAIN_MAP[id] : undefined;
      if (id === "trickroom") state.field.trickRoom = on;
      return;
    }
    case "-sidestart":
    case "-sideend": {
      const side = parts[1]?.slice(0, 2);
      if ((side === "p1" || side === "p2") && parts[2]) setSideCondition(state.sides[side], parts[2], cmd === "-sidestart");
      return;
    }
    case "faint": {
      const parsed = parseIdent(parts[1] ?? "");
      if (!parsed) return;
      const target = parsed.side === state.oppSide ? getOpp(state, parts[1] ?? "") : state.myTeam.find((m) => m.active);
      if (target) Object.assign(target, { hpPercent: 0, fainted: true, active: false });
      return;
    }
    default: {
      const from = fromTag(parts.slice(1));
      const opp = parts[1] ? getOpp(state, parts[1]) : undefined;
      if (!opp) return;
      if (from.startsWith("ability: ")) opp.ability = from.slice(9).trim();
      else if (from.startsWith("item: ")) opp.item = from.slice(6).trim();
    }
  }
}

export function applyProtocolChunk(state, chunk) {
  for (const line of chunk.split(/\r?\n/)) {
    if (line.startsWith("|")) applyProtocolLine(state, line);
  }
}
