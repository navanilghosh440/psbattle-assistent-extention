/**
 * Flow Step 4/5 — Damage, KO & Speed Calculator (`damage-calc.js`)
 * Computes two-way damage rolls, KO odds, forms, sprites, and effective Speed via @smogon/calc.
 */

import { calculate, Field, Generations, Move, Pokemon, Side, toID } from "@smogon/calc";
import { isAbilityDisproven, isItemDisproven, preserveExactPokemonStats } from "./sets.js";

const resolveItem = (gen, raw) => (raw ? gen.items.get(toID(raw))?.name : undefined);
const resolveAbility = (gen, raw) => (raw ? gen.abilities.get(toID(raw))?.name : undefined);

const IN_BATTLE_FORM_BASES = new Set([
  "aegislash", "aegislashblade", "castform", "cherrim", "cramorant", "darmanitan", "darmanitangalar",
  "eiscue", "greninja", "meloetta", "mimikyu", "minior", "morpeko", "necrozma",
  "ogerpon", "palafin", "terapagos", "wishiwashi", "zygarde",
]);

/**
 * Resolves a Showdown species/forme name to a @smogon/calc Species entry,
 * mapping base "Aegislash" to "Aegislash-Shield" and falling back to base
 * species for cosmetic or unlisted formes (e.g. new Champions Megas).
 */
export function resolveCalcSpecies(gen, species) {
  const clean = String(species ?? "").replace(/-\*$/, "").trim();
  if (!clean) return null;

  const id = toID(clean);
  if (!id || id === "unknown") return null;

  const direct = gen.species.get(id);
  if (direct) return { spec: direct, isBaseFallback: false };

  if (id === "aegislash") {
    const shield = gen.species.get("aegislashshield");
    if (shield) return { spec: shield, isBaseFallback: false };
  }

  if (clean.includes("-")) {
    const parts = clean.split("-");
    for (let i = parts.length - 1; i >= 1; i--) {
      const prefix = parts.slice(0, i).join("-");
      const baseSpec = gen.species.get(toID(prefix));
      if (baseSpec) {
        const suffix = parts.slice(i).join("-");
        const isFunctionalForme = /^(Mega|Primal|Gmax|Tera|Stellar|Origin|Crowned|Shadow|Ice|Hero|Terastal|Blade|Shield|Busted|School|Ash|Ultra|Complete)/i.test(suffix);
        return { spec: baseSpec, isBaseFallback: isFunctionalForme };
      }
    }
  }

  return null;
}

/**
 * Returns toggleable alternate forms for a species in the given generation/format.
 */
export function getAvailableForms(genNum, species, formatId = "") {
  if (!species) return [];
  try {
    const gen = Generations.get(genNum);
    const isWildcard = species.endsWith("-*");
    const clean = species.replace(/-\*$/, "").trim();
    const resolved = resolveCalcSpecies(gen, clean);
    if (!resolved) return [];
    const spec = resolved.spec;
    const base = spec.baseSpecies ? (gen.species.get(toID(spec.baseSpecies)) ?? spec) : spec;
    const baseId = toID(base.name);
    const allowMegas = genNum <= 7 || /natdex|nationaldex|champions/i.test(formatId);
    const rawList = [base.name, ...(base.otherFormes ?? [])];
    const seen = new Set();
    const forms = [];
    for (const name of rawList) {
      if (/-Both$/i.test(name)) continue;
      if (genNum !== 8 && /-Gmax$/i.test(name)) continue;
      const isMegaOrPrimal = /-(Mega(-[XY])?|Primal)$/i.test(name);
      if (isMegaOrPrimal && !allowMegas) continue;
      if (!isWildcard && !isMegaOrPrimal && !IN_BATTLE_FORM_BASES.has(baseId) && name !== spec.name) continue;
      const entry = gen.species.get(toID(name));
      if (!entry || seen.has(toID(entry.name))) continue;
      seen.add(toID(entry.name));
      forms.push(entry.name);
    }
    return forms;
  } catch {
    return [];
  }
}

/**
 * Resolves a species or forme name to Pokémon Showdown's sprite filename ID.
 */
export function getPokemonSpriteId(genNum, species) {
  const clean = String(species ?? "").replace(/-\*$/, "").trim();
  const id = toID(clean);
  if (!id || id === "unknown") return "";

  try {
    const gen = Generations.get(genNum || 9);
    const spec = gen.species.get(id);
    if (spec) {
      if (spec.baseSpecies && toID(spec.baseSpecies) !== toID(spec.name)) {
        const baseId = toID(spec.baseSpecies);
        const formeId = toID(spec.name.slice(spec.baseSpecies.length).replace(/^-/, ""));
        return formeId ? `${baseId}-${formeId}` : baseId;
      }
      return toID(spec.name);
    }

    if (clean.includes("-")) {
      const parts = clean.split("-");
      for (let i = parts.length - 1; i >= 1; i--) {
        const prefix = parts.slice(0, i).join("-");
        const baseSpec = gen.species.get(toID(prefix));
        if (baseSpec) {
          const baseId = toID(baseSpec.name);
          const formeId = toID(parts.slice(i).join("-"));
          return formeId ? `${baseId}-${formeId}` : baseId;
        }
      }
    }
  } catch {
    // Fall back to normalized ID when generation lookup fails.
  }

  return id;
}

/**
 * Returns the Pokémon Showdown sprite URL for a species/forme, or "" if unknown.
 */
export function getPokemonSpriteUrl(genNum, species) {
  const spriteId = getPokemonSpriteId(genNum, species);
  return spriteId ? `https://play.pokemonshowdown.com/sprites/dex/${spriteId}.png` : "";
}

function getHighestStatKey(stats) {
  const order = ["atk", "def", "spa", "spd", "spe"];
  let bestKey = "atk";
  let bestVal = -1;
  for (const key of order) {
    const val = stats?.[key] ?? 0;
    if (val > bestVal) {
      bestVal = val;
      bestKey = key;
    }
  }
  return bestKey;
}

function applyParadoxBoost(p, field, ability, item, knownBoostedStat) {
  const abId = toID(ability);
  if (abId !== "protosynthesis" && abId !== "quarkdrive") return;

  if (knownBoostedStat) {
    p.abilityOn = true;
    p.boostedStat = knownBoostedStat;
    return;
  }

  const weatherMatch = abId === "protosynthesis" && (field?.weather === "Sun" || field?.weather === "Harsh Sunshine");
  const terrainMatch = abId === "quarkdrive" && field?.terrain === "Electric";
  const hasBooster = toID(item) === "boosterenergy";

  if (weatherMatch || terrainMatch) {
    p.abilityOn = true;
    p.boostedStat = getHighestStatKey(p.stats);
  } else if (hasBooster) {
    // Booster Energy consumes itself immediately on entry, doubling Acrobatics & boosting highest stat.
    p.item = undefined;
    p.abilityOn = true;
    p.boostedStat = getHighestStatKey(p.stats);
  }
}

/**
 * Computes effective battle Speed including stages, Choice Scarf, Tailwind, Paradox boost, and Paralysis.
 */
export function computeEffectiveSpeed(genNum, calcPokemon, sideCond) {
  let spe = calcPokemon?.stats?.spe ?? 0;
  if (!spe) return 0;

  const boost = calcPokemon.boosts?.spe ?? 0;
  if (boost > 0) spe = Math.floor((spe * (2 + boost)) / 2);
  else if (boost < 0) spe = Math.floor((spe * 2) / (2 - boost));

  if (calcPokemon.abilityOn && calcPokemon.boostedStat === "spe") {
    spe = Math.floor(spe * 1.5);
  }
  if (toID(calcPokemon.item) === "choicescarf") {
    spe = Math.floor(spe * 1.5);
  }
  if (sideCond?.tailwind) {
    spe = spe * 2;
  }
  if (calcPokemon.status === "par" && toID(calcPokemon.ability) !== "quickfeet") {
    spe = Math.floor(spe * (genNum >= 7 ? 0.5 : 0.25));
  }
  return spe;
}

function formatKoShort(koText) {
  if (!koText) return "";
  return koText
    .replace(/\bguaranteed\s+/i, "")
    .replace(/\bchance to\s+/i, "")
    .replace(/\s+after\s+.+$/i, "+")
    .trim();
}

function buildCalcSide(cond) {
  return new Side({
    isSR: cond.stealthRock,
    spikes: cond.spikes,
    isReflect: cond.reflect,
    isLightScreen: cond.lightScreen,
    isAuroraVeil: cond.auroraVeil,
    isTailwind: cond.tailwind,
  });
}

function buildField(state, attackerIsMe) {
  const mySide = buildCalcSide(state.sides[state.mySide ?? "p1"]);
  const oppSide = buildCalcSide(state.sides[state.oppSide ?? "p2"]);
  return new Field({
    gameType: state.field.gameType,
    weather: state.field.weather,
    terrain: state.field.terrain,
    isGravity: Boolean(state.field.gravity),
    isMagicRoom: Boolean(state.field.magicRoom),
    isWonderRoom: Boolean(state.field.wonderRoom),
    attackerSide: attackerIsMe ? mySide : oppSide,
    defenderSide: attackerIsMe ? oppSide : mySide,
  });
}

function buildPlayerPokemon(gen, mon, optsOrTera, fieldState) {
  try {
    const opts = typeof optsOrTera === "object" && optsOrTera !== null ? optsOrTera : { myTera: Boolean(optsOrTera) };
    const cleanOrig = mon.species.replace(/-\*$/, "").trim();
    const overrideSpecies = opts.mySpecies?.replace(/-\*$/, "").trim();
    const isFormOverride = Boolean(
      overrideSpecies && toID(overrideSpecies) !== toID(cleanOrig) && resolveCalcSpecies(gen, overrideSpecies),
    );
    const clean = isFormOverride ? overrideSpecies : cleanOrig;
    const resolved = resolveCalcSpecies(gen, clean);
    if (!resolved) return null;
    const gmaxSpec = opts.myMax === "gmax" ? gen.species.get(toID(`${resolved.spec.name}gmax`)) : null;
    const finalSpecies = gmaxSpec ? gmaxSpec.name : resolved.spec.name;

    const levelMatch = mon.details.match(/L(\d+)/i);
    const useTera = mon.terastallized || opts.myTera;
    const resolvedAbility = resolveAbility(gen, mon.ability);
    const resolvedItem = resolveItem(gen, mon.item);
    const myMods = opts.myBoosts ?? {};
    const boosts = { ...mon.boosts, ...mergeStageOffsets(mon.boosts, myMods) };
    const p = new Pokemon(gen, finalSpecies, {
      level: levelMatch ? Number(levelMatch[1]) : 100,
      item: resolvedItem,
      ability: resolvedAbility,
      teraType: useTera ? mon.teraType : undefined,
      status: mon.status || undefined,
      boosts,
      isDynamaxed: Boolean(opts.myMax),
    });
    if (isFormOverride || (mon.statsNeedRefresh && !resolved.isBaseFallback)) {
      p.originalCurHP = Math.max(1, Math.round(((mon.hpPercent ?? 100) / 100) * p.maxHP()));
    } else {
      preserveExactPokemonStats(p, mon.maxHp, mon.curHp, mon.stats);
    }
    applyParadoxBoost(p, fieldState, resolvedAbility, resolvedItem, mon.boostedStat);
    p.timesAttacked = mon.timesAttacked ?? 0;
    return {
      pokemon: p,
      requestedSpecies: clean,
      fallbackBase: resolved.isBaseFallback ? resolved.spec.name : undefined,
    };
  } catch {
    return null;
  }
}

function buildOpponentPokemon(gen, opp, pred, opts = {}) {
  try {
    const notes = opts.notes ?? {};
    const targetSpecies = notes.species || opts.oppSpecies || opp.species;
    const clean = targetSpecies.replace(/-\*$/, "").trim();
    const resolved = resolveCalcSpecies(gen, clean);
    if (!resolved) return null;
    const gmaxSpec = opts.myMax === "gmax" ? gen.species.get(toID(`${resolved.spec.name}gmax`)) : null;
    const finalSpecies = gmaxSpec ? gmaxSpec.name : resolved.spec.name;

    const fallbackPredItem = pred.set.items.find((it) => !isItemDisproven(opp, it)) ?? opts.fallbackItem;
    const effectiveItem = opp.itemRemoved
      ? undefined
      : opp.item
        ? opp.item
        : notes.item !== undefined
          ? (notes.item || undefined)
          : fallbackPredItem;
    const fallbackPredAbility = pred.set.abilities.find((ab) => !isAbilityDisproven(opp, ab)) ?? opts.fallbackAbility;
    const effectiveAbility = opp.ability ?? notes.ability ?? fallbackPredAbility;
    const predictedTera = (opp.terastallized ? opp.teraType : undefined) ?? notes.teraType ?? opp.teraType ?? pred.set.teraTypes[0];
    const teraType = opp.terastallized ? opp.teraType : (opts.oppTera ? predictedTera : undefined);
    const oppMods = opts.oppBoosts ?? {};
    const boostAdd = opts.oppBoost ?? 0;
    const boosts = {
      ...opp.boosts,
      ...mergeStageOffsets(opp.boosts, {
        atk: oppMods.atk ?? boostAdd,
        def: oppMods.def ?? 0,
        spa: oppMods.spa ?? boostAdd,
        spd: oppMods.spd ?? 0,
      }),
    };
    const resolvedAbility = resolveAbility(gen, effectiveAbility);
    const resolvedItem = resolveItem(gen, effectiveItem);
    const oppGmaxSpec = opts.oppMax === "gmax" ? gen.species.get(toID(`${resolved.spec.name}gmax`)) : null;
    const oppFinalSpecies = oppGmaxSpec ? oppGmaxSpec.name : resolved.spec.name;
    const p = new Pokemon(gen, oppFinalSpecies, {
      level: opp.level || pred.set.level || 100,
      item: resolvedItem,
      ability: resolvedAbility,
      teraType,
      nature: notes.nature ?? pred.set.nature ?? "Hardy",
      evs: notes.evs ?? pred.set.evs,
      ivs: pred.set.ivs,
      boosts,
      isDynamaxed: Boolean(opts.oppMax),
      status: opp.status || undefined,
    });
    p.originalCurHP = Math.max(1, Math.round((opp.hpPercent / 100) * p.maxHP()));
    applyParadoxBoost(p, opts.fieldState, resolvedAbility, resolvedItem, opp.boostedStat);
    p.timesAttacked = opp.timesAttacked ?? 0;
    return {
      pokemon: p,
      requestedSpecies: clean,
      fallbackBase: resolved.isBaseFallback ? resolved.spec.name : undefined,
    };
  } catch {
    return null;
  }
}

function extractRolls(damage) {
  if (typeof damage === "number") return [damage];
  if (Array.isArray(damage) && typeof damage[0] === "number") return damage;
  return [];
}

function safeCalcMove(gen, attacker, defender, moveName, field, moveProbability, useZ = false) {
  try {
    const rageHits = Math.max(0, Math.min(6, attacker.timesAttacked ?? 0));
    const move =
      toID(moveName) === "ragefist" && rageHits > 0
        ? new Move(gen, moveName, { useZ, overrides: { basePower: 50 + rageHits * 50 } })
        : new Move(gen, moveName, { useZ });
    if (!move.bp && move.category === "Status") {
      return {
        moveName: move.name || moveName,
        isStatus: true,
        minDamage: 0,
        maxDamage: 0,
        minPercent: 0,
        maxPercent: 0,
        rolls: [],
        koText: "Status",
        koShort: "Status",
        desc: "Status",
        moveProbability,
      };
    }

    const res = calculate(gen, attacker, defender, move, field);
    const [minDamage, maxDamage] = res.range();
    const defMaxHp = defender.maxHP() || 1;
    const minPercent = Math.round((minDamage / defMaxHp) * 1000) / 10;
    const maxPercent = Math.round((maxDamage / defMaxHp) * 1000) / 10;
    let koText = "Immune";
    if (maxDamage > 0) {
      try {
        koText = res.kochance(false).text || "";
      } catch {
        koText = "";
      }
    }
    const koShort = formatKoShort(koText);

    return {
      moveName: res.move.name || moveName,
      isStatus: false,
      minDamage,
      maxDamage,
      minPercent,
      maxPercent,
      rolls: extractRolls(res.damage),
      koText,
      koShort,
      desc: `${minPercent}–${maxPercent}%${koShort ? ` (${koShort})` : ""}`,
      moveProbability,
    };
  } catch {
    return null;
  }
}

function collectCandidateMovesForSet(pred, prediction, pinnedMoves = []) {
  const probById = new Map(prediction.moves.map((m) => [toID(m.value), m.probability]));
  const seen = new Set();
  const out = [];

  for (const m of [...prediction.pokemon.moves, ...pinnedMoves]) {
    const id = toID(m);
    if (!seen.has(id)) {
      seen.add(id);
      out.push({ name: m, prob: 1 });
    }
  }
  for (const slot of pred.set.moveSlots) {
    for (const m of slot) {
      const id = toID(m);
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ name: m, prob: probById.get(id) ?? pred.probability });
      }
    }
  }
  if (prediction.hasUsageStats) {
    for (const m of prediction.moves) {
      const id = toID(m.value);
      if (!seen.has(id) && m.probability >= 0.05) {
        seen.add(id);
        out.push({ name: m.value, prob: m.probability });
      }
    }
  }
  return out.sort((a, b) => b.prob - a.prob).slice(0, 10);
}

/**
 * Computes the effective Speed of the opponent's most likely predicted set.
 */
export function estimateOpponentSpeed(state, prediction, opts = {}) {
  const topSet = prediction?.sets?.[0];
  if (!topSet) return undefined;
  const gen = Generations.get(state.gen);
  const notes = opts.notes ?? prediction.notes ?? {};
  const built = buildOpponentPokemon(gen, prediction.pokemon, topSet, {
    ...opts,
    notes,
    fallbackItem: prediction.items[0]?.value,
    fallbackAbility: prediction.abilities[0]?.value,
    fieldState: state.field,
  });
  if (!built) return undefined;
  return computeEffectiveSpeed(state.gen, built.pokemon, state.sides[state.oppSide ?? "p2"]);
}

const INTIMIDATE_STATIC_IMMUNE = new Set(["clearbody", "whitesmoke", "fullmetalbody", "hypercutter"]);
const INTIMIDATE_GEN8_IMMUNE = new Set(["innerfocus", "oblivious", "owntempo", "scrappy"]);
const BATTLE_STAT_KEYS = ["atk", "def", "spa", "spd"];
const clampStage = (v) => Math.max(-6, Math.min(6, v));

function mergeStageOffsets(base = {}, offsets = {}) {
  const out = {};
  for (const stat of BATTLE_STAT_KEYS) out[stat] = clampStage((base?.[stat] ?? 0) + (offsets[stat] ?? 0));
  return out;
}

function applyStageOverrides(calcMon, overrides) {
  if (!overrides) return;
  for (const stat of BATTLE_STAT_KEYS) {
    if (overrides[stat] !== undefined) calcMon.boosts[stat] = clampStage(overrides[stat]);
  }
}

function applySwitchInIntimidatePreview(genNum, myCalcMon, oppCalcMon) {
  if (toID(myCalcMon?.ability) !== "intimidate") return undefined;
  const oppAb = toID(oppCalcMon?.ability);
  const oppItem = toID(oppCalcMon?.item);
  if (oppItem === "clearamulet" || INTIMIDATE_STATIC_IMMUNE.has(oppAb) || (genNum >= 8 && INTIMIDATE_GEN8_IMMUNE.has(oppAb))) {
    return "Switch-in Intimidate blocked";
  }
  if (oppAb === "mirrorarmor") {
    if (toID(myCalcMon.item) !== "clearamulet") {
      myCalcMon.boosts.atk = clampStage((myCalcMon.boosts.atk ?? 0) - 1);
    }
    return "Switch-in Intimidate → Mirror Armor (-1 Atk to you)";
  }
  if ((oppAb === "guarddog" && genNum >= 9) || oppAb === "contrary") {
    oppCalcMon.boosts.atk = clampStage((oppCalcMon.boosts.atk ?? 0) + 1);
    return "Switch-in Intimidate → +1 Atk";
  }
  if (oppAb === "defiant") {
    oppCalcMon.boosts.atk = clampStage((oppCalcMon.boosts.atk ?? 0) + 1);
    return "Switch-in Intimidate → Defiant (+1 Atk)";
  }
  if (oppAb === "competitive") {
    oppCalcMon.boosts.atk = clampStage((oppCalcMon.boosts.atk ?? 0) - 1);
    oppCalcMon.boosts.spa = clampStage((oppCalcMon.boosts.spa ?? 0) + 2);
    return "Switch-in Intimidate → Competitive (-1 Atk, +2 SpA)";
  }
  oppCalcMon.boosts.atk = clampStage((oppCalcMon.boosts.atk ?? 0) - 1);
  return "Switch-in Intimidate (-1 Atk)";
}

export function calculateMatchups(state, myMon, prediction, topSetCount = 3, opts = {}) {
  const gen = Generations.get(state.gen);
  const effectiveField =
    opts.weather !== undefined || opts.terrain !== undefined
      ? {
          ...state.field,
          weather: opts.weather !== undefined ? (opts.weather || null) : state.field.weather,
          terrain: opts.terrain !== undefined ? (opts.terrain || null) : state.field.terrain,
        }
      : state.field;
  const effectiveState = effectiveField === state.field ? state : { ...state, field: effectiveField };
  const myBuilt = buildPlayerPokemon(gen, myMon, { myTera: opts.myTera, myMax: opts.myMax, mySpecies: opts.mySpecies, myBoosts: opts.myBoosts }, effectiveField);
  if (!myBuilt) return [];
  const myCalcMon = myBuilt.pokemon;
  applyStageOverrides(myCalcMon, opts.myBoostOverrides);
  const baseMyAtkBoost = myCalcMon.boosts.atk ?? 0;

  const mySideCond = state.sides[state.mySide ?? "p1"];
  const oppSideCond = state.sides[state.oppSide ?? "p2"];
  const fieldAttacking = buildField(effectiveState, true);
  const fieldDefending = buildField(effectiveState, false);
  const notes = opts.notes ?? prediction.notes ?? {};
  const pinnedMoves = notes.pinnedMoves ?? [];
  const results = [];

  const mySpe = computeEffectiveSpeed(state.gen, myCalcMon, mySideCond);
  const oppSpeSamples = [];

  for (const pred of prediction.sets.slice(0, topSetCount)) {
    myCalcMon.boosts.atk = baseMyAtkBoost;
    const fallbackItem = prediction.items[0]?.value;
    const fallbackAbility = prediction.abilities[0]?.value;
    const oppBuilt = buildOpponentPokemon(gen, prediction.pokemon, pred, { ...opts, notes, fallbackItem, fallbackAbility, fieldState: effectiveField });
    if (!oppBuilt) continue;
    const oppCalcMon = oppBuilt.pokemon;

    const intimidatePreview =
      !myMon.active && opts.previewSwitchIn !== false
        ? applySwitchInIntimidatePreview(state.gen, myCalcMon, oppCalcMon)
        : undefined;

    applyStageOverrides(oppCalcMon, opts.oppBoostOverrides);

    const oppSpe = computeEffectiveSpeed(state.gen, oppCalcMon, oppSideCond);
    oppSpeSamples.push(oppSpe);
    if (!prediction.pokemon.item && !prediction.pokemon.itemRemoved && notes.item === undefined) {
      const hasScarfOpt = pred.set.items.some((it) => toID(it) === "choicescarf");
      if (hasScarfOpt && toID(oppCalcMon.item) !== "choicescarf") {
        oppSpeSamples.push(Math.floor(oppSpe * 1.5));
      }
    }

    const myMovesToOpp = myMon.moves
      .map((m) => safeCalcMove(gen, myCalcMon, oppCalcMon, m, fieldAttacking, undefined, Boolean(opts.myZ)))
      .filter(Boolean)
      .sort((a, b) => b.maxPercent - a.maxPercent);

    const oppMovesToMe = collectCandidateMovesForSet(pred, prediction, pinnedMoves)
      .map((m) => safeCalcMove(gen, oppCalcMon, myCalcMon, m.name, fieldDefending, m.prob, Boolean(opts.oppZ)))
      .filter(Boolean)
      .sort((a, b) => b.maxPercent - a.maxPercent);

    const resolvedItem = prediction.pokemon.itemRemoved
      ? "None (removed)"
      : prediction.pokemon.item
        ? prediction.pokemon.item
        : notes.item !== undefined
          ? (notes.item || "None (noted)")
          : (pred.set.items.find((it) => !isItemDisproven(prediction.pokemon, it)) ?? prediction.items[0]?.value ?? "Unknown");

    results.push({
      setName: pred.set.name,
      setProbability: pred.probability,
      species: oppBuilt.fallbackBase ? oppBuilt.requestedSpecies : oppCalcMon.name,
      oppCalcFallback: oppBuilt.fallbackBase ? { requested: oppBuilt.requestedSpecies, base: oppBuilt.fallbackBase } : undefined,
      myCalcFallback: myBuilt.fallbackBase ? { requested: myBuilt.requestedSpecies, base: myBuilt.fallbackBase } : undefined,
      intimidatePreview,
      myEffectiveBoosts: mergeStageOffsets(myCalcMon.boosts),
      oppEffectiveBoosts: mergeStageOffsets(oppCalcMon.boosts),
      item: resolvedItem,
      ability:
        prediction.pokemon.ability ??
        notes.ability ??
        pred.set.abilities.find((ab) => !isAbilityDisproven(prediction.pokemon, ab)) ??
        prediction.abilities[0]?.value ??
        "Unknown",
      teraType:
        (prediction.pokemon.terastallized ? prediction.pokemon.teraType : undefined) ??
        notes.teraType ??
        prediction.pokemon.teraType ??
        pred.set.teraTypes[0],
      mySpe,
      oppSpe,
      myMovesToOpp,
      oppMovesToMe,
    });
  }

  const minOppSpe = oppSpeSamples.length ? Math.min(...oppSpeSamples) : undefined;
  const maxOppSpe = oppSpeSamples.length ? Math.max(...oppSpeSamples) : undefined;
  for (const r of results) {
    r.oppSpeRange = minOppSpe !== undefined ? { min: minOppSpe, max: maxOppSpe } : undefined;
  }

  return results;
}
