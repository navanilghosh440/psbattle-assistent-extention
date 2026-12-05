import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { applyProtocolChunk, createInitialBattleState } from "../src/core/protocol-parser.js";
import { predictPokemonSets } from "../src/core/set-predictor.js";
import { parseRandbatsJson, parseSmogonSetsJson } from "../src/core/set-provider.js";

const offlineSetsRaw = JSON.parse(
  await readFile(new URL("../sim/fixtures/sets-offline.json", import.meta.url), "utf8"),
);

test("narrows Great Tusk OU set probability as clues accumulate", () => {
  const index = parseSmogonSetsJson("gen9ou", offlineSetsRaw.sets.gen9ou);
  const candidates = index.bySpecies.get("greattusk") ?? [];
  assert.equal(candidates.length, 3);

  const state = createInitialBattleState("battle-gen9ou-1");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"ident":"p1: Gholdengo","details":"Gholdengo","condition":"315/315","active":true,"stats":{"atk":140,"def":226,"spa":365,"spd":218,"spe":267},"moves":["Shadow Ball"]}]}}',
      "|switch|p2a: Great Tusk|Great Tusk|100/100",
    ].join("\n"),
  );

  const tusk = state.oppTeam[0];
  const initialPred = predictPokemonSets(9, tusk, candidates);
  assert.ok(initialPred.sets[0].probability < 0.6);

  applyProtocolChunk(
    state,
    [
      "|move|p2a: Great Tusk|Rapid Spin|p1a: Gholdengo",
      "|move|p2a: Great Tusk|Stealth Rock|p1a: Gholdengo",
      "|-heal|p2a: Great Tusk|100/100|[from] item: Leftovers",
    ].join("\n"),
  );

  const updatedPred = predictPokemonSets(9, tusk, candidates);
  assert.equal(updatedPred.sets[0].set.name, "Bulky Utility (Leftovers)");
  assert.ok(updatedPred.sets[0].probability > 0.95);
  assert.equal(updatedPred.items[0].value, "Leftovers");
});

test("eliminates Heavy-Duty Boots Dragapult when it takes Stealth Rock damage", () => {
  const index = parseSmogonSetsJson("gen9ou", offlineSetsRaw.sets.gen9ou);
  const candidates = index.bySpecies.get("dragapult") ?? [];

  const state = createInitialBattleState("battle-gen9ou-2");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"ident":"p1: Tusk","details":"Great Tusk","condition":"400/400","active":true,"stats":{"atk":300,"def":300,"spa":100,"spd":150,"spe":220},"moves":["Ice Spinner"]}]}}',
      "|switch|p2a: Dragapult|Dragapult, F|100/100",
      "|-damage|p2a: Dragapult|88/100|[from] Stealth Rock",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], candidates);
  assert.equal(pred.sets[0].set.name, "Choice Specs");
  assert.ok(pred.sets[0].probability > 0.95);
});

test("narrows Random Battle Dragonite away from Choice Band after Dragon Dance", () => {
  const index = parseRandbatsJson("gen9randombattle", offlineSetsRaw.randbats.gen9randombattle);
  const candidates = index.bySpecies.get("dragonite") ?? [];

  const state = createInitialBattleState("battle-gen9randombattle-3");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] Random Battle",
      '|request|{"side":{"id":"p1","pokemon":[{"ident":"p1: Gengar","details":"Gengar, L81","condition":"230/230","active":true,"stats":{"atk":130,"def":140,"spa":253,"spd":164,"spe":221},"moves":["Shadow Ball"]}]}}',
      "|switch|p2a: Dragonite|Dragonite, L74, M|100/100",
      "|move|p2a: Dragonite|Dragon Dance|p2a: Dragonite",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], candidates);
  assert.equal(pred.sets[0].set.name, "Dragon Dance Sweeper");
  assert.ok(pred.sets[0].probability > 0.95);
});

test("pinned notes recalculate predictions while keeping base odds and auto-clear when disproven", () => {
  const index = parseSmogonSetsJson("gen9ou", offlineSetsRaw.sets.gen9ou);
  const candidates = index.bySpecies.get("greattusk") ?? [];

  const state = createInitialBattleState("battle-gen9ou-notes");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"ident":"p1: Gholdengo","details":"Gholdengo","condition":"315/315","active":true,"stats":{"atk":140,"def":226,"spa":365,"spd":218,"spe":267},"moves":["Shadow Ball"]}]}}',
      "|switch|p2a: Great Tusk|Great Tusk|100/100",
    ].join("\n"),
  );

  const tusk = state.oppTeam[0];
  const notedPred = predictPokemonSets(9, tusk, candidates, {
    item: "Choice Scarf",
    pinnedMoves: ["Knock Off"],
  });
  assert.equal(notedPred.sets[0].set.name, "Choice Scarf");
  assert.equal(notedPred.notes.item, "Choice Scarf");
  assert.ok(notedPred.baseItems.some((i) => i.value === "Leftovers"));

  // Opponent uses two different moves -> Choice Scarf note must auto-clear
  applyProtocolChunk(
    state,
    ["|move|p2a: Great Tusk|Rapid Spin|p1a: Gholdengo", "|move|p2a: Great Tusk|Stealth Rock|p1a: Gholdengo"].join("\n"),
  );

  const afterDisproof = predictPokemonSets(9, tusk, candidates, notedPred.notes);
  assert.equal(afterDisproof.notes.item, undefined);
  assert.ok(afterDisproof.clearedNotes.some((msg) => msg.includes("Choice Scarf disproven")));
  assert.equal(afterDisproof.sets[0].set.name, "Bulky Utility (Leftovers)");
});

test("rules out Choice only when switching moves without switching out, and rules out Assault Vest on status moves", () => {
  const rbIndex = parseRandbatsJson("gen9randombattle", {
    Slowking: {
      level: 86,
      roles: {
        "Bulky Pivot": {
          moves: ["Scald", "Psychic Noise", "Slack Off", "Thunder Wave"],
          items: ["Assault Vest", "Choice Specs", "Heavy-Duty Boots"],
          abilities: ["Regenerator"],
        },
      },
    },
  });
  const candidates = rbIndex.bySpecies.get("slowking") ?? [];
  const state = createInitialBattleState("battle-gen9randombattle-rules");

  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] Random Battle",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Dragapult, L77","condition":"260/260","active":true,"stats":{"atk":190,"def":150,"spa":170,"spd":150,"spe":260},"moves":["Shadow Ball"]}]}}',
      "|switch|p2a: Slowking|Slowking, L86, M|100/100",
      "|move|p2a: Slowking|Scald|p1a: Dragapult",
      "|switch|p2a: Gengar|Gengar, L81|100/100",
      "|switch|p2a: Slowking|Slowking, L86, M|100/100",
      "|move|p2a: Slowking|Psychic Noise|p1a: Dragapult",
    ].join("\n"),
  );

  const slowking = state.oppTeam.find((m) => m.species === "Slowking");
  assert.equal(slowking.hasUsedMultipleMoves, false);
  const afterSwitchPred = predictPokemonSets(9, slowking, candidates, { item: "Assault Vest" });
  assert.ok(afterSwitchPred.baseItems.some((i) => i.value === "Choice Specs"));

  // Using Slack Off (Status) in the same stay-in rules out BOTH Assault Vest and Choice Specs!
  applyProtocolChunk(state, "|move|p2a: Slowking|Slack Off|p2a: Slowking");
  assert.equal(slowking.hasUsedMultipleMoves, true);
  assert.equal(slowking.hasUsedStatusMove, true);

  const finalPred = predictPokemonSets(9, slowking, candidates, afterSwitchPred.notes);
  assert.equal(finalPred.notes.item, undefined);
  assert.ok(finalPred.clearedNotes.some((msg) => msg.includes("Assault Vest disproven")));
  assert.deepEqual(
    finalPred.items.map((i) => i.value),
    ["Heavy-Duty Boots"],
  );
});

test("rules out impossible items (Air Balloon, Leftovers) and abilities (Intimidate, Levitate, Flash Fire, Magic Guard, Vital Spirit)", () => {
  const rbIndex = parseRandbatsJson("gen9randombattle", {
    Salamence: {
      level: 77,
      roles: {
        Sweeper: {
          moves: ["Dragon Dance", "Outrage"],
          items: ["Air Balloon", "Leftovers", "Heavy-Duty Boots"],
          abilities: ["Intimidate", "Moxie"],
        },
      },
    },
    Bronzong: {
      level: 88,
      roles: {
        Tank: {
          moves: ["Stealth Rock", "Gyro Ball"],
          items: ["Leftovers"],
          abilities: ["Levitate", "Heatproof"],
        },
      },
    },
    Clefable: {
      level: 83,
      roles: {
        Utility: {
          moves: ["Moonblast", "Moonlight"],
          items: ["Leftovers"],
          abilities: ["Magic Guard", "Unaware"],
        },
      },
    },
  });

  const state = createInitialBattleState("battle-gen9randombattle-abilities");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] Random Battle",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Great Tusk, L79","condition":"315/315","active":true,"stats":{"atk":220,"def":220,"spa":100,"spd":120,"spe":180},"moves":["Earthquake","Fire Punch","Spore"]}]}}',
      "|switch|p1a: Great Tusk|Great Tusk, L79|315/315",
      "|switch|p2a: Salamence|Salamence, L77, M|100/100",
      "|turn|1",
      "|move|p1a: Great Tusk|Rock Slide|p2a: Salamence",
      "|-damage|p2a: Salamence|60/100",
      "|upkeep",
      "|switch|p2a: Bronzong|Bronzong, L88|100/100",
      "|move|p1a: Great Tusk|Earthquake|p2a: Bronzong",
      "|-damage|p2a: Bronzong|55/100",
      "|switch|p2a: Clefable|Clefable, L83, F|100/100",
      "|-damage|p2a: Clefable|88/100|[from] Stealth Rock",
    ].join("\n"),
  );

  const mencePred = predictPokemonSets(9, state.oppTeam[0], rbIndex.bySpecies.get("salamence"), { ability: "Intimidate" });
  assert.deepEqual(mencePred.abilities.map((a) => a.value), ["Moxie"]);
  assert.equal(mencePred.notes.ability, undefined);
  assert.deepEqual(mencePred.items.map((i) => i.value), ["Heavy-Duty Boots"]);

  const zongPred = predictPokemonSets(9, state.oppTeam[1], rbIndex.bySpecies.get("bronzong"));
  assert.deepEqual(zongPred.abilities.map((a) => a.value), ["Heatproof"]);

  const clefPred = predictPokemonSets(9, state.oppTeam[2], rbIndex.bySpecies.get("clefable"));
  assert.deepEqual(clefPred.abilities.map((a) => a.value), ["Unaware"]);
});
