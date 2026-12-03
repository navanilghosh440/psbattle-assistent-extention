import { calculate, Field, Generations, Move, Pokemon, Side, toID } from "@smogon/calc";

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
    attackerSide: attackerIsMe ? mySide : oppSide,
    defenderSide: attackerIsMe ? oppSide : mySide,
  });
}

function buildPlayerPokemon(gen, mon) {
  try {
    const clean = mon.species.replace(/-\*$/, "").trim();
    if (!gen.species.get(toID(clean))) return null;
    const levelMatch = mon.details.match(/L(\d+)/i);
    const p = new Pokemon(gen, clean, {
      level: levelMatch ? Number(levelMatch[1]) : 100,
      item: mon.item || undefined,
      ability: mon.ability || undefined,
      teraType: mon.terastallized ? mon.teraType : undefined,
      status: mon.status || undefined,
      boosts: mon.boosts,
    });
    // Overwrite calculated stats with exact values sent by Showdown |request|.
    if (mon.maxHp > 0) {
      p.rawStats.hp = p.stats.hp = mon.maxHp;
      p.originalCurHP = Math.max(1, Math.min(mon.maxHp, mon.curHp));
    }
    for (const s of ["atk", "def", "spa", "spd", "spe"]) {
      if (mon.stats[s] > 0) p.rawStats[s] = p.stats[s] = mon.stats[s];
    }
    return p;
  } catch {
    return null;
  }
}

function buildOpponentPokemon(gen, opp, pred) {
  try {
    const clean = opp.species.replace(/-\*$/, "").trim();
    if (!gen.species.get(toID(clean))) return null;
    const p = new Pokemon(gen, clean, {
      level: opp.level || pred.set.level || 100,
      item: (opp.itemRemoved ? undefined : (opp.item ?? pred.set.items[0])) || undefined,
      ability: (opp.ability ?? pred.set.abilities[0]) || undefined,
      teraType: opp.terastallized ? opp.teraType : undefined,
      nature: pred.set.nature || "Hardy",
      evs: pred.set.evs,
      ivs: pred.set.ivs,
      boosts: opp.boosts,
      status: opp.status || undefined,
    });
    p.originalCurHP = Math.max(1, Math.round((opp.hpPercent / 100) * p.maxHP()));
    return p;
  } catch {
    return null;
  }
}

function safeCalcMove(gen, attacker, defender, moveName, field, moveProbability) {
  try {
    const move = new Move(gen, moveName);
    if (!move.bp && move.category === "Status") {
      return {
        moveName: move.name || moveName,
        minDamage: 0,
        maxDamage: 0,
        minPercent: 0,
        maxPercent: 0,
        koText: "Status",
        desc: `${move.name || moveName} (Status)`,
        moveProbability,
      };
    }

    const res = calculate(gen, attacker, defender, move, field);
    const [minDamage, maxDamage] = res.range();
    const defMaxHp = defender.maxHP() || 1;
    const minPercent = Math.round((minDamage / defMaxHp) * 1000) / 10;
    const maxPercent = Math.round((maxDamage / defMaxHp) * 1000) / 10;
    let koText = "Immune / 0%";
    if (maxDamage > 0) {
      try {
        koText = res.kochance(false).text || "";
      } catch {
        koText = "";
      }
    }

    return {
      moveName: res.move.name || moveName,
      minDamage,
      maxDamage,
      minPercent,
      maxPercent,
      koText,
      desc: `${minPercent}–${maxPercent}%${koText ? ` (${koText})` : ""}`,
      moveProbability,
    };
  } catch {
    return null;
  }
}

function collectCandidateMovesForSet(pred, prediction) {
  const probById = new Map(prediction.moves.map((m) => [toID(m.value), m.probability]));
  const seen = new Set();
  const out = [];

  for (const m of prediction.pokemon.moves) {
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
  return out.sort((a, b) => b.prob - a.prob).slice(0, 6);
}

export function calculateMatchups(state, myActive, prediction, topSetCount = 3) {
  const gen = Generations.get(state.gen);
  const myCalcMon = buildPlayerPokemon(gen, myActive);
  if (!myCalcMon) return [];

  const fieldAttacking = buildField(state, true);
  const fieldDefending = buildField(state, false);
  const results = [];

  for (const pred of prediction.sets.slice(0, topSetCount)) {
    const oppCalcMon = buildOpponentPokemon(gen, prediction.pokemon, pred);
    if (!oppCalcMon) continue;

    const myMovesToOpp = myActive.moves
      .map((m) => safeCalcMove(gen, myCalcMon, oppCalcMon, m, fieldAttacking))
      .filter(Boolean)
      .sort((a, b) => b.maxPercent - a.maxPercent);

    const oppMovesToMe = collectCandidateMovesForSet(pred, prediction)
      .map((m) => safeCalcMove(gen, oppCalcMon, myCalcMon, m.name, fieldDefending, m.prob))
      .filter(Boolean)
      .sort((a, b) => b.maxPercent - a.maxPercent);

    results.push({
      setName: pred.set.name,
      setProbability: pred.probability,
      item: prediction.pokemon.itemRemoved
        ? "None (removed)"
        : (prediction.pokemon.item ?? pred.set.items[0] ?? "Unknown"),
      ability: prediction.pokemon.ability ?? pred.set.abilities[0] ?? "Unknown",
      teraType: prediction.pokemon.teraType ?? pred.set.teraTypes[0],
      myMovesToOpp,
      oppMovesToMe,
    });
  }

  return results;
}
