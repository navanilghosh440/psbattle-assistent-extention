import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  calculateMatchups,
  computeEffectiveSpeed,
  estimateOpponentSpeed,
  getAvailableForms,
  getPokemonSpriteId,
  getPokemonSpriteUrl,
} from "../src/core/damage-calc.js";
import { applyProtocolChunk, createInitialBattleState } from "../src/core/protocol-parser.js";
import { predictPokemonSets } from "../src/core/set-predictor.js";
import { buildFallbackSets, FormatSetProvider, parseRandbatsJson, parseSmogonSetsJson } from "../src/core/set-provider.js";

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

test("resolves Showdown sprite IDs and URLs for species, forms, and unknown entries", () => {
  assert.equal(getPokemonSpriteId(9, "Great Tusk"), "greattusk");
  assert.equal(getPokemonSpriteId(9, "Ho-Oh"), "hooh");
  assert.equal(getPokemonSpriteId(9, "Porygon-Z"), "porygonz");
  assert.equal(getPokemonSpriteId(9, "Nidoran-F"), "nidoranf");
  assert.equal(getPokemonSpriteId(9, "Urshifu-*"), "urshifu");
  assert.equal(getPokemonSpriteId(9, "Urshifu-Rapid-Strike"), "urshifu-rapidstrike");
  assert.equal(getPokemonSpriteId(9, "Ogerpon-Wellspring-Tera"), "ogerpon-wellspringtera");
  assert.equal(getPokemonSpriteId(9, "Charizard-Mega-X"), "charizard-megax");
  assert.equal(getPokemonSpriteId(9, "Gastrodon-East"), "gastrodon-east");
  assert.equal(getPokemonSpriteId(9, "Tatsugiri-Droopy"), "tatsugiri-droopy");
  assert.equal(getPokemonSpriteId(9, "Unknown"), "");
  assert.equal(getPokemonSpriteUrl(9, "Unknown"), "");
  assert.equal(
    getPokemonSpriteUrl(9, "Gholdengo"),
    "https://play.pokemonshowdown.com/sprites/dex/gholdengo.png",
  );
});

test("estimates opponent most likely speed independently of player team", () => {
  const index = parseSmogonSetsJson("gen9ou", offlineSetsRaw.sets.gen9ou);
  const state = createInitialBattleState("battle-gen9ou-speed");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      "|switch|p2a: Gholdengo|Gholdengo|100/100",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], index.bySpecies.get("gholdengo") ?? []);
  const baseSpe = estimateOpponentSpeed(state, pred);
  assert.equal(baseSpe, 439);

  const nonScarfSpe = estimateOpponentSpeed(state, pred, { notes: { item: "Leftovers" } });
  assert.equal(nonScarfSpe, 293);
});

test("calculates matchups and forms for Aegislash and cosmetic forms", () => {
  const aegiForms = getAvailableForms(9, "Aegislash", "gen9championsnationaldex");
  assert.ok(aegiForms.includes("Aegislash-Shield"));
  assert.ok(aegiForms.includes("Aegislash-Blade"));

  const state = createInitialBattleState("battle-gen9championsnationaldex-1");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9 Champions] National Dex",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Blaziken, F","condition":"262/304","active":true,"stats":{"atk":276,"def":176,"spa":256,"spd":176,"spe":196},"moves":["Swords Dance","Close Combat","Flare Blitz","Protect"],"baseAbility":"Speed Boost","item":"Blazikenite"}]}}',
      "|switch|p1a: Blaziken|Blaziken, F|262/304",
      "|switch|p2a: Aegislash|Aegislash, F|93/100",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], buildFallbackSets("Aegislash", 100));
  const matchups = calculateMatchups(state, state.myTeam[0], pred, 1);
  assert.equal(matchups.length, 1);
  assert.equal(matchups[0].species, "Aegislash-Shield");
  assert.equal(matchups[0].oppCalcFallback, undefined);
  assert.ok(matchups[0].myMovesToOpp.length > 0);
  assert.ok(matchups[0].oppSpe > 0);

  // Cosmetic form Gastrodon-East also resolves cleanly without fallback warning
  applyProtocolChunk(state, "|switch|p2a: Gastrodon|Gastrodon-East, M|100/100");
  const gastroPred = predictPokemonSets(9, state.oppTeam[1], buildFallbackSets("Gastrodon-East", 100));
  const gastroMatchups = calculateMatchups(state, state.myTeam[0], gastroPred, 1);
  assert.equal(gastroMatchups.length, 1);
  assert.equal(gastroMatchups[0].oppCalcFallback, undefined);
});

test("handles Mega protocol items and unlisted Champions Mega evolutions without Leftovers or empty calcs", () => {
  const state = createInitialBattleState("battle-gen9championsnationaldex-2");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9 Champions] National Dex",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Magearna","condition":"223/301","active":true,"stats":{"atk":203,"def":266,"spa":325,"spd":266,"spe":166},"moves":["Fleur Cannon","Flash Cannon","Volt Switch","Pain Split"],"baseAbility":"Soul-Heart","item":"Leftovers"}]}}',
      "|switch|p1a: Magearna|Magearna|223/301",
      "|switch|p2a: Greninja|Greninja, M|100/100",
      "|-ability|p2a: Greninja|Protean",
      "|move|p2a: Greninja|Flip Turn|p1a: Magearna",
      "|-mega|p2a: Greninja|Greninja|Greninjite",
      "|detailschange|p2a: Greninja|Greninja-Mega, M",
    ].join("\n"),
  );

  const oppGren = state.oppTeam[0];
  assert.equal(oppGren.species, "Greninja-Mega");
  assert.equal(oppGren.item, "Greninjite");

  const pred = predictPokemonSets(9, oppGren, buildFallbackSets(oppGren.species, 100, oppGren.moves));
  const matchups = calculateMatchups(state, state.myTeam[0], pred, 1);
  assert.equal(matchups.length, 1);
  assert.equal(matchups[0].species, "Greninja-Mega");
  assert.deepEqual(matchups[0].oppCalcFallback, { requested: "Greninja-Mega", base: "Greninja" });
  assert.ok(matchups[0].myMovesToOpp.length > 0);
  assert.ok(matchups[0].oppMovesToMe.length > 0);
  assert.ok(matchups[0].oppSpe > 0);

  // Even if |-mega| was not observed, fallback sets for Greninja-Mega must never predict Leftovers/Boots/Scarf
  const unrevealedMegaMon = { ...oppGren, item: undefined };
  const fallbackMegaSets = buildFallbackSets("Greninja-Mega", 100, ["Flip Turn"]);
  const unrevealedPred = predictPokemonSets(9, unrevealedMegaMon, fallbackMegaSets);
  assert.equal(unrevealedPred.items[0]?.value, "Mega Stone");
  assert.ok(!unrevealedPred.items.some((it) => /leftovers|boots|scarf/i.test(it.value)));

  // Non-Mega Stone items from existing sets are disproven for Mega-evolved mons (except Rayquaza-Mega)
  const badMegaPred = predictPokemonSets(9, unrevealedMegaMon, [
    {
      id: "grenmega::test",
      name: "Test",
      priorWeight: 1,
      level: 100,
      items: ["Leftovers", "Greninjite"],
      abilities: ["Protean"],
      teraTypes: [],
      nature: "Timid",
      evs: { spe: 252 },
      ivs: {},
      moveSlots: [["Flip Turn"]],
    },
  ]);
  assert.equal(badMegaPred.items[0]?.value, "Greninjite");
});
