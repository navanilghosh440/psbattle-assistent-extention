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
