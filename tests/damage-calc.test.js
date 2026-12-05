import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { calculateMatchups, computeEffectiveSpeed, getAvailableForms } from "../src/core/damage-calc.js";
import { applyProtocolChunk, createInitialBattleState } from "../src/core/protocol-parser.js";
import { predictPokemonSets } from "../src/core/set-predictor.js";
import { FormatSetProvider, parseRandbatsJson, parseSmogonSetsJson } from "../src/core/set-provider.js";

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

test("resolves lowercase Showdown request item/ability IDs and merges partial randbats EVs", () => {
  const index = parseSmogonSetsJson("gen9ou", offlineSetsRaw.sets.gen9ou);
  const state = createInitialBattleState("battle-gen9ou-ids");

  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Dragapult, M","condition":"317/317","active":true,"stats":{"atk":248,"def":186,"spa":299,"spd":187,"spe":421},"moves":["shadowball"],"baseAbility":"infiltrator","item":"choicespecs"}]}}',
      "|switch|p1a: Dragapult|Dragapult, M|317/317",
      "|switch|p2a: Gholdengo|Gholdengo|100/100",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], index.bySpecies.get("gholdengo") ?? []);
  const matchups = calculateMatchups(state, state.myTeam[0], pred, 1);
  const shadowBall = matchups[0].myMovesToOpp.find((m) => m.moveName === "Shadow Ball");
  // Choice Specs boost must apply (maxDamage >= 280 rather than unboosted ~222)
  assert.ok(shadowBall && shadowBall.maxDamage >= 280, `Expected Choice Specs damage, got ${shadowBall?.maxDamage}`);
  assert.equal(shadowBall.rolls.length, 16);

  // Opp +2 boost override increases incoming opponent damage
  const boosted = calculateMatchups(state, state.myTeam[0], pred, 1, { oppBoost: 2, oppTera: true });
  assert.ok(boosted[0].oppMovesToMe[0].maxDamage > matchups[0].oppMovesToMe[0].maxDamage);

  const rbIndex = parseRandbatsJson("gen9randombattle", {
    Abomasnow: {
      level: 84,
      roles: { "Bulky Support": { moves: ["Blizzard"], evs: { hp: 77 } } },
    },
  });
  const abomaEvs = rbIndex.bySpecies.get("abomasnow")[0].evs;
  assert.deepEqual(abomaEvs, { hp: 77, atk: 85, def: 85, spa: 85, spd: 85, spe: 85 });
});

test("lists toggleable forms, computes effective speed, and applies form/item notes in matchups", () => {
  const palafinForms = getAvailableForms(9, "Palafin");
  assert.ok(palafinForms.includes("Palafin"));
  assert.ok(palafinForms.includes("Palafin-Hero"));

  const urshifuForms = getAvailableForms(9, "Urshifu-*");
  assert.ok(urshifuForms.includes("Urshifu"));
  assert.ok(urshifuForms.includes("Urshifu-Rapid-Strike"));

  const scarfSpeed = computeEffectiveSpeed(9, { stats: { spe: 200 }, item: "Choice Scarf", boosts: { spe: 1 } }, { tailwind: true });
  // 200 * 1.5 (boost +1) = 300 -> * 1.5 (Scarf) = 450 -> * 2 (Tailwind) = 900
  assert.equal(scarfSpeed, 900);

  const index = parseSmogonSetsJson("gen9ou", offlineSetsRaw.sets.gen9ou);
  const state = createInitialBattleState("battle-gen9ou-forms");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Palafin, M","condition":"341/341","active":true,"stats":{"atk":176,"def":180,"spa":142,"spd":160,"spe":236},"moves":["Jet Punch"],"baseAbility":"Zero to Hero","item":"Choice Band"}]}}',
      "|switch|p1a: Palafin|Palafin, M|341/341",
      "|switch|p2a: Great Tusk|Great Tusk|100/100",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], index.bySpecies.get("greattusk") ?? []);
  const baseCalc = calculateMatchups(state, state.myTeam[0], pred, 1);
  const heroCalc = calculateMatchups(state, state.myTeam[0], pred, 1, { mySpecies: "Palafin-Hero" });

  assert.ok(heroCalc[0].myMovesToOpp[0].maxDamage > baseCalc[0].myMovesToOpp[0].maxDamage);
});

test("accounts for Booster Energy Protosynthesis boost and item consumption for Acrobatics", () => {
  const rbIndex = parseRandbatsJson("gen9randombattle", {
    "Articuno-Galar": {
      level: 84,
      roles: {
        "Bulky Setup": {
          moves: ["Calm Mind", "Hurricane", "Psyshock", "Recover"],
          items: ["Heavy-Duty Boots"],
          abilities: ["Competitive"],
        },
      },
    },
  });

  const state = createInitialBattleState("battle-gen9randombattle-booster");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] Random Battle",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Roaring Moon, L72","condition":"270/270","active":false,"stats":{"atk":242,"def":144,"spa":121,"spd":187,"spe":213},"moves":["Knock Off","Outrage","Acrobatics","Dragon Dance"],"baseAbility":"Protosynthesis","item":"Booster Energy"}]}}',
      "|switch|p2a: Articuno|Articuno-Galar, L84|100/100",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], rbIndex.bySpecies.get("articunogalar") ?? []);
  const matchups = calculateMatchups(state, state.myTeam[0], pred, 1);
  const acro = matchups[0].myMovesToOpp.find((m) => m.moveName === "Acrobatics");
  const outrage = matchups[0].myMovesToOpp.find((m) => m.moveName === "Outrage");

  // With Booster Energy consumed (110 BP Acrobatics) + 1.3x Atk Protosynthesis, Acrobatics hits >30% (not ~12%)
  assert.ok(acro && acro.maxPercent >= 30, `Expected boosted 110 BP Acrobatics >= 30%, got ${acro?.maxPercent}`);
  assert.ok(outrage && outrage.maxPercent >= 50, `Expected boosted Outrage >= 50%, got ${outrage?.maxPercent}`);

  // Live |-start| protosynthesisspe applies 1.5x Speed
  applyProtocolChunk(
    state,
    [
      "|switch|p1a: Roaring Moon|Roaring Moon, L72|270/270",
      "|-enditem|p1a: Roaring Moon|Booster Energy",
      "|-start|p1a: Roaring Moon|protosynthesisspe",
    ].join("\n"),
  );
  const speMatchup = calculateMatchups(state, state.myTeam[0], pred, 1);
  assert.equal(speMatchup[0].mySpe, 319);
});
