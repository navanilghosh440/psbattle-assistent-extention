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
import { predictPokemonSets, reconcileNotesWithClues } from "../src/core/set-predictor.js";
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

  provider.seedFormat(
    parseRandbatsJson("gen9randombattle", {
      Maushold: {
        level: 76,
        roles: {
          "Tidy Up": {
            moves: ["Tidy Up", "Population Bomb", "Bite", "Encore"],
            items: ["Heavy-Duty Boots", "Wide Lens"],
            abilities: ["Technician"],
            teraTypes: ["Normal"],
          },
        },
      },
      Slowbro: {
        level: 85,
        roles: { Calm: { moves: ["Scald"], abilities: ["Regenerator"] } },
      },
    }),
  );

  // Cosmetic forme Maushold-Four resolves to base Maushold sets, while regional Slowbro-Galar does NOT collapse to Slowbro
  const mausholdSets = provider.getSetsForSpecies("gen9randombattle", "Maushold-Four", 76);
  assert.equal(mausholdSets[0].abilities[0], "Technician");
  const galarSlowbroSets = provider.getSetsForSpecies("gen9randombattle", "Slowbro-Galar", 85);
  assert.equal(galarSlowbroSets[0].name, "Standard (Unlisted)");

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

test("factors in Sword of Ruin and previews Intimidate Attack drop when selecting a benched Intimidate Pokémon", () => {
  const rbIndex = parseRandbatsJson("gen9randombattle", {
    Leafeon: {
      level: 88,
      roles: {
        "Swords Dance": {
          moves: ["Swords Dance", "Leaf Blade", "Double-Edge", "Knock Off"],
          items: ["Life Orb"],
          abilities: ["Chlorophyll"],
        },
      },
    },
    Dragapult: {
      level: 77,
      roles: {
        "Mixed Attacker": {
          moves: ["Dragon Darts"],
          items: ["Life Orb"],
          abilities: ["Clear Body"],
        },
      },
    },
    Kingambit: {
      level: 74,
      roles: {
        "Swords Dance": {
          moves: ["Kowtow Cleave"],
          items: ["Leftovers"],
          abilities: ["Defiant"],
        },
      },
    },
  });

  const state = createInitialBattleState("battle-gen9randombattle-abilities");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] Random Battle",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Chien-Pao, L72","condition":"234/234","active":true,"stats":{"atk":215,"def":140,"spa":148,"spd":112,"spe":215},"moves":["Icicle Crash"],"baseAbility":"Sword of Ruin","item":""},{"details":"Wyrdeer, L84","condition":"331/331","active":false,"stats":{"atk":215,"def":160,"spa":215,"spd":165,"spe":150},"moves":["Psyshield Bash"],"baseAbility":"Intimidate","item":"Leftovers"}]}}',
      "|switch|p1a: Chien-Pao|Chien-Pao, L72|234/234",
      "|switch|p2a: Leafeon|Leafeon, L88|100/100",
      "|-boost|p2a: Leafeon|atk|1",
    ].join("\n"),
  );

  const leafPred = predictPokemonSets(9, state.oppTeam[0], rbIndex.bySpecies.get("leafeon") ?? []);
  const paoWithRuin = calculateMatchups(state, state.myTeam[0], leafPred, 1);
  const paoNoRuin = calculateMatchups(state, { ...state.myTeam[0], ability: "Pressure" }, leafPred, 1);
  assert.ok(paoWithRuin[0].myMovesToOpp[0].maxDamage > paoNoRuin[0].myMovesToOpp[0].maxDamage * 1.25);

  // Previewing benched Wyrdeer (Intimidate) drops +1 Leafeon down to 0 Atk
  const wyrdeerPreview = calculateMatchups(state, state.myTeam[1], leafPred, 1);
  assert.equal(wyrdeerPreview[0].intimidatePreview, "Switch-in Intimidate (-1 Atk)");
  const wyrdeerNoIntimidate = calculateMatchups(state, state.myTeam[1], leafPred, 1, { previewSwitchIn: false });
  assert.ok(wyrdeerPreview[0].oppMovesToMe[0].maxDamage < wyrdeerNoIntimidate[0].oppMovesToMe[0].maxDamage);

  // Active Intimidate Pokémon does not double-apply -1 Atk
  const activeWyrdeer = calculateMatchups(state, { ...state.myTeam[1], active: true }, leafPred, 1);
  assert.equal(activeWyrdeer[0].intimidatePreview, undefined);
  assert.equal(activeWyrdeer[0].oppMovesToMe[0].maxDamage, wyrdeerNoIntimidate[0].oppMovesToMe[0].maxDamage);

  // Clear Body blocks Intimidate preview; Defiant nets +1 Atk
  applyProtocolChunk(state, "|switch|p2a: Dragapult|Dragapult, L77|100/100");
  const pultPred = predictPokemonSets(9, state.oppTeam[1], rbIndex.bySpecies.get("dragapult") ?? []);
  const vsClearBody = calculateMatchups(state, state.myTeam[1], pultPred, 1);
  assert.equal(vsClearBody[0].intimidatePreview, "Switch-in Intimidate blocked");

  applyProtocolChunk(state, "|switch|p2a: Kingambit|Kingambit, L74|100/100");
  const gambitPred = predictPokemonSets(9, state.oppTeam[2], rbIndex.bySpecies.get("kingambit") ?? []);
  const vsDefiant = calculateMatchups(state, state.myTeam[1], gambitPred, 1);
  const vsDefiantRaw = calculateMatchups(state, state.myTeam[1], gambitPred, 1, { previewSwitchIn: false });
  assert.equal(vsDefiant[0].intimidatePreview, "Switch-in Intimidate → Defiant (+1 Atk)");
  assert.ok(vsDefiant[0].oppMovesToMe[0].maxDamage > vsDefiantRaw[0].oppMovesToMe[0].maxDamage);
});

test("applies per-stat myBoosts and oppBoosts across all -6 to +6 stages", () => {
  const index = parseSmogonSetsJson("gen9ou", offlineSetsRaw.sets.gen9ou);
  const state = createInitialBattleState("battle-gen9ou-stages");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Dragapult, M","condition":"317/317","active":true,"stats":{"atk":248,"def":186,"spa":299,"spd":187,"spe":421},"moves":["Shadow Ball","U-turn"],"baseAbility":"Infiltrator","item":"Choice Specs"}]}}',
      "|switch|p1a: Dragapult|Dragapult, M|317/317",
      "|switch|p2a: Gholdengo|Gholdengo|100/100",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], index.bySpecies.get("gholdengo") ?? []);
  const neutral = calculateMatchups(state, state.myTeam[0], pred, 1);
  const myMaxSpa = calculateMatchups(state, state.myTeam[0], pred, 1, { myBoosts: { spa: 6 } });
  const oppMinSpd = calculateMatchups(state, state.myTeam[0], pred, 1, { oppBoosts: { spd: -6 } });
  const myMaxDef = calculateMatchups(state, state.myTeam[0], pred, 1, { myBoosts: { spd: 6 }, oppBoosts: { spa: -2 } });

  const baseSB = neutral[0].myMovesToOpp.find((m) => m.moveName === "Shadow Ball").maxDamage;
  const plus6SB = myMaxSpa[0].myMovesToOpp.find((m) => m.moveName === "Shadow Ball").maxDamage;
  const minus6SpdSB = oppMinSpd[0].myMovesToOpp.find((m) => m.moveName === "Shadow Ball").maxDamage;
  assert.ok(plus6SB >= baseSB * 3.5);
  assert.ok(minus6SpdSB >= baseSB * 3.5);

  const baseIncoming = neutral[0].oppMovesToMe[0].maxDamage;
  const tankedIncoming = myMaxDef[0].oppMovesToMe[0].maxDamage;
  assert.ok(tankedIncoming < baseIncoming / 4);
});

test("exposes myEffectiveBoosts and oppEffectiveBoosts for auto-detection and supports manual overrides", () => {
  const rbIndex = parseRandbatsJson("gen9randombattle", {
    Leafeon: {
      level: 88,
      roles: {
        "Swords Dance": {
          moves: ["Swords Dance", "Leaf Blade", "Double-Edge", "Knock Off"],
          items: ["Life Orb"],
          abilities: ["Chlorophyll"],
        },
      },
    },
  });
  const state = createInitialBattleState("battle-gen9rb-autostages");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] Random Battle",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Chien-Pao, L72","condition":"234/234","active":true,"stats":{"atk":224,"def":155,"spa":170,"spd":135,"spe":235},"moves":["Icicle Crash"],"baseAbility":"Sword of Ruin"},{"details":"Wyrdeer, L84","condition":"300/300","active":false,"stats":{"atk":220,"def":170,"spa":220,"spd":180,"spe":155},"moves":["Psyshield Bash"],"baseAbility":"Intimidate"}]}}',
      "|switch|p1a: Chien-Pao|Chien-Pao, L72|234/234",
      "|switch|p2a: Leafeon|Leafeon, L88|100/100",
      "|-boost|p2a: Leafeon|atk|1",
      "|-unboost|p1a: Chien-Pao|def|1",
    ].join("\n"),
  );

  const leafPred = predictPokemonSets(9, state.oppTeam[0], rbIndex.bySpecies.get("leafeon") ?? []);
  const activeRes = calculateMatchups(state, state.myTeam[0], leafPred, 1);
  assert.deepEqual(activeRes[0].myEffectiveBoosts, { atk: 0, def: -1, spa: 0, spd: 0 });
  assert.deepEqual(activeRes[0].oppEffectiveBoosts, { atk: 1, def: 0, spa: 0, spd: 0 });

  // Previewing benched Intimidate Wyrdeer auto-drops opp effective Atk stage to 0
  const switchRes = calculateMatchups(state, state.myTeam[1], leafPred, 1);
  assert.deepEqual(switchRes[0].oppEffectiveBoosts, { atk: 0, def: 0, spa: 0, spd: 0 });

  // Manual override takes precedence over both live stage and switch-in Intimidate
  const manualRes = calculateMatchups(state, state.myTeam[1], leafPred, 1, {
    myBoostOverrides: { def: 2 },
    oppBoostOverrides: { atk: 3 },
  });
  assert.deepEqual(manualRes[0].myEffectiveBoosts, { atk: 0, def: 2, spa: 0, spd: 0 });
  assert.deepEqual(manualRes[0].oppEffectiveBoosts, { atk: 3, def: 0, spa: 0, spd: 0 });
});

test("scales Rage Fist base power by +50 per direct hit taken (up to 6 hits) across switches", () => {
  const index = parseSmogonSetsJson("gen9ou", {
    Annihilape: {
      "Bulk Up": {
        moves: ["Rage Fist", "Drain Punch", "Bulk Up", "Taunt"],
        item: "Leftovers",
        ability: "Defiant",
        evs: { hp: 240, atk: 16, spd: 252 },
        nature: "Careful",
      },
    },
    Mew: {
      Utility: { moves: ["Psychic"], item: "Leftovers", ability: "Synchronize" },
    },
  });

  const state = createInitialBattleState("battle-gen9ou-ragefist");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Annihilape, L100","condition":"421/421","active":true,"stats":{"atk":270,"def":196,"spa":122,"spd":216,"spe":216},"moves":["Rage Fist"],"baseAbility":"Defiant"},{"details":"Mew, L100","condition":"341/341","active":false,"stats":{"atk":212,"def":236,"spa":236,"spd":236,"spe":236},"moves":["Psychic"],"baseAbility":"Synchronize"}]}}',
      "|switch|p1a: Annihilape|Annihilape|421/421",
      "|switch|p2a: Annihilape|Annihilape|100/100",
    ].join("\n"),
  );

  const oppPred = predictPokemonSets(9, state.oppTeam[0], index.bySpecies.get("annihilape"));
  const base0 = calculateMatchups(state, state.myTeam[0], oppPred, 1)[0];
  const dmg0 = base0.myMovesToOpp[0].maxDamage;
  const oppDmg0 = base0.oppMovesToMe[0].maxDamage;

  // Player hits opp once (indirect Stealth Rock / Rocky Helmet / Burn ignored), opp hits player across 2 multi-hit blows and persists after switch
  applyProtocolChunk(
    state,
    [
      "|move|p1a: Annihilape|Rage Fist|p2a: Annihilape",
      "|-damage|p2a: Annihilape|60/100",
      "|-damage|p1a: Annihilape|350/421|[from] item: Rocky Helmet|[of] p2a: Annihilape",
      "|-damage|p2a: Annihilape|54/100|[from] brn",
      "|move|p2a: Annihilape|Rage Fist|p1a: Annihilape",
      "|-damage|p1a: Annihilape|290/421",
      "|-damage|p1a: Annihilape|230/421",
      "|switch|p1a: Mew|Mew|341/341",
      "|switch|p1a: Annihilape|Annihilape|230/421",
    ].join("\n"),
  );

  assert.equal(state.myTeam[0].timesAttacked, 2);
  assert.equal(state.oppTeam[0].timesAttacked, 1);

  const scaled = calculateMatchups(state, state.myTeam[0], oppPred, 1)[0];
  const dmg2 = scaled.myMovesToOpp[0].maxDamage;
  const oppDmg1 = scaled.oppMovesToMe[0].maxDamage;
  assert.ok(dmg2 >= dmg0 * 2.8 && dmg2 <= dmg0 * 3.2);
  assert.ok(oppDmg1 >= oppDmg0 * 1.8 && oppDmg1 <= oppDmg0 * 2.2);
});

test("notes.evs and notes.nature override opponent speed and damage calculations", () => {
  const index = parseSmogonSetsJson("gen9ou", offlineSetsRaw.sets.gen9ou);
  const state = createInitialBattleState("battle-gen9ou-ev-notes");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Dragapult, M","condition":"317/317","active":true,"stats":{"atk":248,"def":186,"spa":299,"spd":187,"spe":421},"moves":["Shadow Ball"],"baseAbility":"Infiltrator","item":"Choice Specs"}]}}',
      "|switch|p1a: Dragapult|Dragapult, M|317/317",
      "|switch|p2a: Gholdengo|Gholdengo|100/100",
    ].join("\n"),
  );

  const opp = state.oppTeam[0];
  const sets = index.bySpecies.get("gholdengo") ?? [];
  const rawNotes = { evs: { hp: 252, atk: 0, def: 0, spa: 0, spd: 252, spe: 4 }, nature: "Calm", pinnedMoves: [] };
  const { notes: reconciled } = reconcileNotesWithClues(opp, rawNotes);
  assert.deepEqual(reconciled.evs, rawNotes.evs);
  assert.equal(reconciled.nature, "Calm");

  const pred = predictPokemonSets(9, opp, sets, reconciled);
  const baseSpe = estimateOpponentSpeed(state, pred, { notes: { item: "Leftovers" } });
  const bulkySpe = estimateOpponentSpeed(state, pred, {
    notes: { item: "Leftovers", evs: reconciled.evs, nature: reconciled.nature },
  });
  assert.ok(bulkySpe < baseSpe, `Expected 4 Spe Calm (${bulkySpe}) < default (${baseSpe})`);

  const baseCalc = calculateMatchups(state, state.myTeam[0], pred, 1, { notes: { item: "Leftovers" } })[0];
  const bulkyCalc = calculateMatchups(state, state.myTeam[0], pred, 1, {
    notes: { item: "Leftovers", evs: reconciled.evs, nature: reconciled.nature },
  })[0];
  assert.ok(
    bulkyCalc.myMovesToOpp[0].maxPercent < baseCalc.myMovesToOpp[0].maxPercent,
    "Expected 252 HP / 252 SpD Calm to reduce Shadow Ball %",
  );
});

test("preserves exact player stats across @smogon/calc clone() and syncs Magic Room + mid-turn -enditem", () => {
  const landoSet = [
    {
      id: "lando::helmet",
      name: "Rocky Helmet",
      priorWeight: 1,
      level: 100,
      items: ["Rocky Helmet"],
      abilities: ["Intimidate"],
      teraTypes: ["Water"],
      nature: "Impish",
      evs: { hp: 252, atk: 0, def: 164, spa: 0, spd: 0, spe: 92 },
      ivs: {},
      moveSlots: [["Earthquake"]],
    },
  ];
  const state = createInitialBattleState("battle-gen9ou-exact-stats");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      // 372 Atk = 252+ Adamant Blaziken (0 Atk Serious is 276)
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Blaziken, M","condition":"301/301","active":true,"stats":{"atk":372,"def":176,"spa":230,"spd":176,"spe":259},"moves":["Flare Blitz"],"baseAbility":"Speed Boost","item":"Life Orb"}]}}',
      "|switch|p1a: Blaziken|Blaziken, M|301/301",
      "|switch|p2a: Landorus|Landorus-Therian, M|100/100",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, state.oppTeam[0], landoSet);
  const calc = calculateMatchups(state, state.myTeam[0], pred, 1, { myBoostOverrides: { atk: 1 } })[0];
  const fb = calc.myMovesToOpp[0];
  // With exact 372 Atk +1 Life Orb Flare Blitz -> ~84-99%, NOT ~62-73% (which 0 Atk 276 would deal)
  assert.ok(fb.minPercent >= 80, `Expected >= 80% with 372 Atk, got ${fb.minPercent}%`);

  // Mid-turn -enditem on player clears Life Orb cleanly; Magic Room suppresses Rocky Helmet/items too
  applyProtocolChunk(state, "|-enditem|p1a: Blaziken|Life Orb");
  const afterDrop = calculateMatchups(state, state.myTeam[0], pred, 1, { myBoostOverrides: { atk: 1 } })[0];
  assert.ok(afterDrop.myMovesToOpp[0].minPercent < fb.minPercent - 15);
});
