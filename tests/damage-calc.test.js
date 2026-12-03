import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { calculateMatchups } from "../src/core/damage-calc.js";
import { applyProtocolChunk, createInitialBattleState } from "../src/core/protocol-parser.js";
import { predictPokemonSets } from "../src/core/set-predictor.js";
import { FormatSetProvider, parseSmogonSetsJson } from "../src/core/set-provider.js";

const offlineSetsRaw = JSON.parse(
  await readFile(new URL("../sim/fixtures/sets-offline.json", import.meta.url), "utf8"),
);

test("calculates accurate two-way damage matchups and shows removed items", () => {
  const index = parseSmogonSetsJson("gen9ou", offlineSetsRaw.sets.gen9ou);
  const state = createInitialBattleState("battle-gen9ou-calc");

  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Dragapult, M","condition":"317/317","active":true,"stats":{"atk":248,"def":186,"spa":299,"spd":187,"spe":421},"moves":["Draco Meteor","Shadow Ball","Flamethrower","U-turn"],"baseAbility":"Infiltrator","item":"Choice Specs","teraType":"Ghost"}]}}',
      "|switch|p1a: Dragapult|Dragapult, M|317/317",
      "|switch|p2a: Gholdengo|Gholdengo|100/100",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], index.bySpecies.get("gholdengo") ?? []);
  const matchups = calculateMatchups(state, state.myTeam[0], pred, 2);
  assert.equal(matchups.length, 2);

  const shadowBall = matchups[0].myMovesToOpp.find((m) => m.moveName === "Shadow Ball");
  assert.ok(shadowBall && shadowBall.maxPercent >= 100);

  applyProtocolChunk(state, "|-enditem|p2a: Gholdengo|Air Balloon");
  const afterKnock = calculateMatchups(state, state.myTeam[0], pred, 1);
  assert.equal(afterKnock[0].item, "None (removed)");
});

test("prefix matching applies only to wildcard species and provider evicts oldest formats", async () => {
  const provider = new FormatSetProvider({ maxCachedFormats: 2 });
  provider.seedFormat(
    parseSmogonSetsJson("gen9ubers", {
      Mewtwo: { Scarf: { moves: ["Psystrike"], item: "Choice Scarf", ability: "Pressure" } },
      "Urshifu-Rapid-Strike": { Scarf: { moves: ["Surging Strikes"], item: "Choice Scarf", ability: "Unseen Fist" } },
    }),
  );

  const mewSets = provider.getSetsForSpecies("gen9ubers", "Mew", 100);
  assert.equal(mewSets[0].name, "Standard (Unlisted)");

  const urshifuSets = provider.getSetsForSpecies("gen9ubers", "Urshifu-*", 100);
  assert.equal(urshifuSets[0].moveSlots[0][0], "Surging Strikes");

  provider.seedFormat({ formatId: "gen9ou", bySpecies: new Map() });
  provider.seedFormat({ formatId: "gen9uu", bySpecies: new Map() });
  assert.equal(provider.getCachedFormat("gen9ubers"), undefined);
});
