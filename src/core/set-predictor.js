import { calcStat, Generations, toID } from "@smogon/calc";

const CHOICE_ITEMS = new Set(["choiceband", "choicespecs", "choicescarf"]);
const PRIMAL_ORBS = { groudonprimal: "redorb", kyogreprimal: "blueorb" };

const isStoneLockedMega = (species) =>
  Boolean(species && /-Mega(-[XYZ])?$/i.test(species) && !/^Rayquaza-Mega$/i.test(species));

/**
 * Returns true if battle clues rule out the given item for this Pokémon.
 */
export function isItemDisproven(pokemon, rawItem) {
  if (!pokemon || pokemon.itemRemoved) return false;
  const id = toID(rawItem);
  if (!id) return false;
  if (isStoneLockedMega(pokemon.species)) {
    const calcItem = Generations.get(9).items.get(id);
    if (calcItem && !calcItem.megaEvolves) return true;
  }
  const requiredOrb = PRIMAL_ORBS[toID(pokemon.species)];
  if (requiredOrb && id !== requiredOrb) return true;
  if (pokemon.disprovedItems?.includes(id)) return true;
  if (CHOICE_ITEMS.has(id) && pokemon.hasUsedMultipleMoves) return true;
  if (id === "assaultvest" && pokemon.hasUsedStatusMove) return true;
  if (id === "heavydutyboots" && pokemon.tookHazardDamageWithoutKnockOff) return true;
  return false;
}

/**
 * Returns true if battle clues rule out the given ability for this Pokémon.
 */
export function isAbilityDisproven(pokemon, rawAbility) {
  if (!pokemon || pokemon.ability) return false;
  const id = toID(rawAbility);
  return Boolean(id && pokemon.disprovedAbilities?.includes(id));
}

function resolveSpeedSpec(gen, species) {
  const clean = String(species ?? "").replace(/-\*$/, "").trim();
  const id = toID(clean);
  const direct = gen.species.get(id);
  if (direct) return direct;
  if (id === "aegislash") return gen.species.get("aegislashshield");
  if (clean.includes("-")) {
    const parts = clean.split("-");
    for (let i = parts.length - 1; i >= 1; i--) {
      const base = gen.species.get(toID(parts.slice(0, i).join("-")));
      if (base) return base;
    }
  }
  return undefined;
}

function estimateSetSpeed(genNum, species, set) {
  try {
    const gen = Generations.get(genNum);
    const spec = resolveSpeedSpec(gen, species);
    if (!spec) return undefined;
    let spe = calcStat(gen, "spe", spec.baseStats.spe, set.ivs.spe ?? 31, set.evs.spe ?? 0, set.level, set.nature);
    if (set.items.length === 1 && toID(set.items[0]) === "choicescarf") spe = Math.floor(spe * 1.5);
    return spe;
  } catch {
    return undefined;
  }
}

function aggregateFeature(sets, getOpts) {
  const weights = new Map();
  for (const entry of sets) {
    const opts = getOpts(entry.set).filter(Boolean);
    if (!opts.length) continue;
    const share = entry.probability / opts.length;
    for (const opt of opts) {
      const id = toID(opt);
      const prev = weights.get(id);
      if (prev) prev.prob += share;
      else weights.set(id, { label: opt, prob: share });
    }
  }
  return Array.from(weights.values())
    .sort((a, b) => b.prob - a.prob)
    .map((x) => ({ value: x.label, probability: x.prob }));
}

function aggregateMoves(sets, observedMoves) {
  const weights = new Map();
  const seenObserved = new Set(observedMoves.map((m) => toID(m)));
  for (const m of observedMoves) weights.set(toID(m), { label: m, prob: 1 });

  const addProb = (move, delta) => {
    const id = toID(move);
    if (!id || seenObserved.has(id)) return;
    const prev = weights.get(id);
    if (prev) prev.prob = Math.min(1, prev.prob + delta);
    else weights.set(id, { label: move, prob: Math.min(1, delta) });
  };

  for (const entry of sets) {
    const slots = entry.set.moveSlots;
    const isRandbatPool = slots.length === 1 && slots[0].length > 4;
    if (isRandbatPool) {
      const scale = Math.min(1, 4 / slots[0].length);
      for (const m of slots[0]) addProb(m, entry.probability * scale);
    } else {
      for (const slot of slots) {
        if (!slot.length) continue;
        const share = entry.probability / slot.length;
        for (const m of slot) addProb(m, share);
      }
    }
  }

  return Array.from(weights.values())
    .sort((a, b) => b.prob - a.prob)
    .map((x) => ({ value: x.label, probability: x.prob }));
}

/**
 * Reconciles user-pinned notes against newly revealed or disproven protocol clues.
 */
export function reconcileNotesWithClues(pokemon, rawNotes = {}) {
  const next = {
    pinnedMoves: Array.isArray(rawNotes.pinnedMoves) ? [...rawNotes.pinnedMoves] : [],
    lastObservedSpecies: pokemon.species,
  };
  if (rawNotes.species) next.species = rawNotes.species;
  if (rawNotes.item !== undefined) next.item = rawNotes.item;
  if (rawNotes.ability) next.ability = rawNotes.ability;
  if (rawNotes.teraType) next.teraType = rawNotes.teraType;

  const cleared = [];

  if (next.species && rawNotes.lastObservedSpecies && toID(rawNotes.lastObservedSpecies) !== toID(pokemon.species)) {
    cleared.push(`Form updated to ${pokemon.species}`);
    delete next.species;
  }

  if (next.item !== undefined) {
    if (pokemon.item || pokemon.itemRemoved) {
      delete next.item;
    } else if (next.item && isItemDisproven(pokemon, next.item)) {
      cleared.push(`${next.item} disproven`);
      delete next.item;
    }
  }

  if (next.ability) {
    if (pokemon.ability) {
      delete next.ability;
    } else if (isAbilityDisproven(pokemon, next.ability)) {
      cleared.push(`${next.ability} disproven`);
      delete next.ability;
    }
  }

  if (next.teraType && pokemon.terastallized && pokemon.teraType) {
    delete next.teraType;
  }

  const confirmedMoveIds = new Set(pokemon.moves.map((m) => toID(m)));
  const seenPins = new Set();
  const maxPins = Math.max(0, 4 - pokemon.moves.length);
  next.pinnedMoves = next.pinnedMoves
    .filter((m) => {
      const id = toID(m);
      if (!id || confirmedMoveIds.has(id) || seenPins.has(id)) return false;
      seenPins.add(id);
      return true;
    })
    .slice(0, maxPins);

  return { notes: next, cleared };
}

function applyNotesToPokemon(pokemon, notes) {
  const hasNotes =
    notes &&
    (notes.item !== undefined || notes.ability || notes.teraType || notes.pinnedMoves?.length || notes.species);
  if (!hasNotes) return pokemon;

  return {
    ...pokemon,
    species: notes.species || pokemon.species,
    item: pokemon.item ?? (notes.item ? notes.item : undefined),
    itemRemoved: pokemon.itemRemoved || notes.item === "",
    ability: pokemon.ability ?? notes.ability ?? undefined,
    teraType: (pokemon.terastallized ? pokemon.teraType : undefined) ?? notes.teraType ?? pokemon.teraType,
    moves: [...pokemon.moves, ...(notes.pinnedMoves ?? [])],
  };
}

function scoreCandidates(genNum, pokemon, candidates) {
  const scored = candidates.map((set) => {
    let weight = Math.max(1e-6, set.priorWeight);

    for (const move of pokemon.moves) {
      const id = toID(move);
      const hasMove = set.moveSlots.some((slot) => slot.some((m) => toID(m) === id));
      weight *= hasMove ? 1.15 : 0.01;
    }

    if (pokemon.item) {
      const itemId = toID(pokemon.item);
      if (set.items.some((it) => toID(it) === itemId)) weight *= 1.25;
      else if (set.items.length) weight *= 0.015;
    }

    if (set.items.length && set.items.every((it) => isItemDisproven(pokemon, it))) {
      weight *= 0.005;
    }

    if (pokemon.ability && set.abilities.length) {
      const abId = toID(pokemon.ability);
      weight *= set.abilities.some((ab) => toID(ab) === abId) ? 1.2 : 0.01;
    } else if (set.abilities.length && set.abilities.every((ab) => isAbilityDisproven(pokemon, ab))) {
      weight *= 0.005;
    }

    if (pokemon.teraType && set.teraTypes.length) {
      const teraId = toID(pokemon.teraType);
      weight *= set.teraTypes.some((t) => toID(t) === teraId) ? 1.2 : 0.05;
    }

    if (pokemon.boosts.spe === 0 && pokemon.status !== "par" && (pokemon.speedGreaterThan.length || pokemon.speedLessThan.length)) {
      const estSpe = estimateSetSpeed(genNum, pokemon.species, set);
      if (estSpe !== undefined) {
        if (pokemon.speedGreaterThan.some((v) => estSpe < v)) weight *= 0.05;
        if (pokemon.speedLessThan.some((v) => estSpe > v)) weight *= 0.05;
      }
    }

    return { set, weight };
  });

  const total = scored.reduce((sum, x) => sum + x.weight, 0) || 1;
  const sets = scored
    .map((x) => ({ set: x.set, probability: x.weight / total }))
    .sort((a, b) => b.probability - a.probability);

  return {
    pokemon,
    sets,
    moves: aggregateMoves(sets, pokemon.moves),
    items: pokemon.itemRemoved
      ? [{ value: "None", probability: 1 }]
      : pokemon.item
        ? [{ value: pokemon.item, probability: 1 }]
        : aggregateFeature(sets, (s) => s.items.filter((it) => !isItemDisproven(pokemon, it))),
    abilities: pokemon.ability
      ? [{ value: pokemon.ability, probability: 1 }]
      : aggregateFeature(sets, (s) => s.abilities.filter((ab) => !isAbilityDisproven(pokemon, ab))),
    teraTypes: pokemon.teraType ? [{ value: pokemon.teraType, probability: 1 }] : aggregateFeature(sets, (s) => s.teraTypes),
  };
}

export function predictPokemonSets(genNum, pokemon, candidates, rawNotes = null) {
  const { notes, cleared } = reconcileNotesWithClues(pokemon, rawNotes ?? {});
  const base = scoreCandidates(genNum, pokemon, candidates);
  const notedMon = applyNotesToPokemon(pokemon, notes);
  const active = notedMon === pokemon ? base : scoreCandidates(genNum, notedMon, candidates);

  return {
    ...active,
    pokemon,
    baseItems: base.items,
    baseAbilities: base.abilities,
    baseTeraTypes: base.teraTypes,
    baseMoves: base.moves,
    notes,
    clearedNotes: cleared,
  };
}
