import { calcStat, Generations, toID } from "@smogon/calc";

const CHOICE_ITEMS = new Set(["choiceband", "choicespecs", "choicescarf"]);

function estimateSetSpeed(genNum, species, set) {
  try {
    const gen = Generations.get(genNum);
    const spec = gen.species.get(toID(species.replace(/-\*$/, "")));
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

export function predictPokemonSets(genNum, pokemon, candidates) {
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

    if (pokemon.hasUsedMultipleMoves && !pokemon.itemRemoved && set.items.length && set.items.every((it) => CHOICE_ITEMS.has(toID(it)))) {
      weight *= 0.005;
    }

    if (pokemon.tookHazardDamageWithoutKnockOff && set.items.length && set.items.every((it) => toID(it) === "heavydutyboots")) {
      weight *= 0.005;
    }

    if (pokemon.ability && set.abilities.length) {
      const abId = toID(pokemon.ability);
      weight *= set.abilities.some((ab) => toID(ab) === abId) ? 1.2 : 0.01;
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
    items: pokemon.item ? [{ value: pokemon.item, probability: 1 }] : aggregateFeature(sets, (s) => s.items),
    abilities: pokemon.ability ? [{ value: pokemon.ability, probability: 1 }] : aggregateFeature(sets, (s) => s.abilities),
    teraTypes: pokemon.teraType ? [{ value: pokemon.teraType, probability: 1 }] : aggregateFeature(sets, (s) => s.teraTypes),
  };
}
