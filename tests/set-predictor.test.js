import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { applyProtocolChunk, createInitialBattleState } from "../src/core/protocol-parser.js";
import { predictPokemonSets } from "../src/core/set-predictor.js";
import { FormatSetProvider, parseRandbatsJson, parseSmogonSetsJson, parseUsageStatsJson } from "../src/core/set-provider.js";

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

test("populates all possible species abilities with probabilities instead of Unknown when set data lacks abilities", () => {
  const provider = new FormatSetProvider();
  const candidates = provider.getSetsForSpecies("gen9custom", "Maushold-Four", 76, [], null, [
    "Friend Guard",
    "Cheek Pouch",
    "Technician",
  ]);
  const state = createInitialBattleState("battle-gen9custom-abilities");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] Custom Game",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Gliscor, L79","condition":"250/250","active":true,"stats":{"atk":180,"def":230,"spa":90,"spd":160,"spe":200},"moves":["Earthquake"]}]}}',
      "|switch|p2a: Maushold|Maushold-Four, L76|100/100",
    ].join("\n"),
  );

  const predAll = predictPokemonSets(9, state.oppTeam[0], candidates, null, [
    "Friend Guard",
    "Cheek Pouch",
    "Technician",
  ]);
  assert.equal(predAll.abilities.length, 3);
  assert.ok(Math.abs(predAll.abilities[0].probability - 1 / 3) < 1e-6);

  // Move probabilities must NOT be normalized to sum to 1 across 4 slots
  const singleSetPred = predictPokemonSets(9, state.oppTeam[0], [
    {
      id: "maushold::tidyup",
      name: "Tidy Up",
      priorWeight: 1,
      level: 76,
      items: ["Wide Lens"],
      abilities: ["Technician"],
      teraTypes: ["Normal"],
      nature: "Hardy",
      evs: {},
      ivs: {},
      moveSlots: [["Tidy Up"], ["Population Bomb"], ["Bite"], ["Encore"]],
    },
  ]);
  assert.equal(singleSetPred.moves[0].probability, 1);
  assert.equal(singleSetPred.moves[3].probability, 1);

  // If one ability is disproven, remaining abilities re-normalize cleanly
  state.oppTeam[0].disprovedAbilities.push("friendguard");
  const predTwo = predictPokemonSets(9, state.oppTeam[0], candidates, null, [
    "Friend Guard",
    "Cheek Pouch",
    "Technician",
  ]);
  assert.deepEqual(predTwo.abilities.map((a) => a.value), ["Cheek Pouch", "Technician"]);
  assert.ok(Math.abs(predTwo.abilities[0].probability - 0.5) < 1e-6);
});

test("updates most likely EV spread in real time from damage rolls (multi-set, unlisted fallback, crits, multi-hit)", () => {
  // 1. Re-weights existing multi-set candidates when opponent survives a move offensive EVs cannot survive
  const gholdCandidates = [
    {
      id: "ghold::off",
      name: "Choice Scarf",
      priorWeight: 0.8,
      level: 100,
      items: ["Choice Scarf"],
      abilities: ["Good as Gold"],
      teraTypes: ["Steel"],
      nature: "Timid",
      evs: { hp: 0, atk: 0, def: 0, spa: 252, spd: 4, spe: 252 },
      ivs: {},
      moveSlots: [["Shadow Ball"], ["Make It Rain"], ["Trick"], ["Recover"]],
    },
    {
      id: "ghold::spd",
      name: "SpD Bulky",
      priorWeight: 0.2,
      level: 100,
      items: ["Leftovers"],
      abilities: ["Good as Gold"],
      teraTypes: ["Water"],
      nature: "Calm",
      evs: { hp: 252, atk: 0, def: 4, spa: 0, spd: 252, spe: 0 },
      ivs: {},
      moveSlots: [["Shadow Ball"], ["Make It Rain"], ["Nasty Plot"], ["Recover"]],
    },
  ];

  const state1 = createInitialBattleState("battle-gen9ou-dmg-ev-1");
  applyProtocolChunk(
    state1,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Dragapult, L100","condition":"317/317","active":true,"stats":{"atk":248,"def":186,"spa":299,"spd":187,"spe":421},"moves":["Shadow Ball"],"baseAbility":"Infiltrator","item":"Choice Specs"}]}}',
      "|switch|p1a: Dragapult|Dragapult|317/317",
      "|switch|p2a: Gholdengo|Gholdengo|100/100",
    ].join("\n"),
  );
  assert.equal(predictPokemonSets(9, state1.oppTeam[0], gholdCandidates).sets[0].set.name, "Choice Scarf");

  // Shadow Ball leaves Gholdengo at 26/100 (74% damage) -> impossible for 0 HP / 4 SpD Timid (113-133%)
  applyProtocolChunk(
    state1,
    ["|turn|1", "|move|p1a: Dragapult|Shadow Ball|p2a: Gholdengo", "|-damage|p2a: Gholdengo|26/100"].join("\n"),
  );
  const afterHit = predictPokemonSets(9, state1.oppTeam[0], gholdCandidates, null, [], { formatId: "gen9ou" });
  assert.equal(afterHit.sets[0].set.name, "SpD Bulky");
  assert.equal(afterHit.sets[0].set.nature, "Calm");
  assert.ok(afterHit.sets[0].probability > 0.9);
  assert.deepEqual(afterHit.evRanges.spd, { min: 120, max: 252 });

  // 2. Infers matching EV spread even when only 1 offensive set existed in the tier pool
  const unlistedCheck = predictPokemonSets(9, state1.oppTeam[0], [gholdCandidates[0]], null, [], { formatId: "gen9ou" });
  assert.equal(unlistedCheck.sets[0].set.nature, "Calm");
  assert.equal(unlistedCheck.sets[0].set.evs.spd, 252);
  assert.equal(unlistedCheck.sets[0].set.evs.hp, 252);

  // 3. Uses exact player HP loss to distinguish 252+ Atk vs 0 Atk, respects |-crit|, and ignores multi-hit
  const tuskCandidates = [
    {
      id: "tusk::def",
      name: "Defensive",
      priorWeight: 0.7,
      level: 100,
      items: ["Leftovers"],
      abilities: ["Protosynthesis"],
      teraTypes: ["Steel"],
      nature: "Impish",
      evs: { hp: 252, atk: 0, def: 252, spa: 0, spd: 4, spe: 0 },
      ivs: {},
      moveSlots: [["Close Combat"], ["Earthquake"], ["Rapid Spin"], ["Stealth Rock"]],
    },
    {
      id: "tusk::atk",
      name: "Offensive",
      priorWeight: 0.3,
      level: 100,
      items: ["Leftovers"],
      abilities: ["Protosynthesis"],
      teraTypes: ["Steel"],
      nature: "Adamant",
      evs: { hp: 0, atk: 252, def: 0, spa: 0, spd: 4, spe: 252 },
      ivs: {},
      moveSlots: [["Close Combat"], ["Earthquake"], ["Rapid Spin"], ["Ice Spinner"]],
    },
  ];

  // Non-crit 138 HP Close Combat -> outside Defensive [93..111], matches Offensive [124..147]
  const state2 = createInitialBattleState("battle-gen9ou-dmg-ev-2");
  applyProtocolChunk(
    state2,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Skarmory, L100","condition":"334/334","active":true,"stats":{"atk":176,"def":416,"spa":116,"spd":176,"spe":176},"moves":["Roost"],"baseAbility":"Sturdy","item":"Leftovers"}]}}',
      "|switch|p1a: Skarmory|Skarmory|334/334",
      "|switch|p2a: Great Tusk|Great Tusk|100/100",
      "|turn|1",
      "|move|p2a: Great Tusk|Close Combat|p1a: Skarmory",
      "|-damage|p1a: Skarmory|196/334",
    ].join("\n"),
  );
  const tuskAfterExactHit = predictPokemonSets(9, state2.oppTeam[0], tuskCandidates);
  assert.equal(tuskAfterExactHit.sets[0].set.name, "Offensive");
  assert.ok(tuskAfterExactHit.sets[0].probability > 0.9);

  // Critical hit 154 HP Close Combat (|-crit| emitted after |-damage|) -> compatible with Defensive [141..166] too
  const state3 = createInitialBattleState("battle-gen9ou-dmg-ev-3");
  applyProtocolChunk(
    state3,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Skarmory, L100","condition":"334/334","active":true,"stats":{"atk":176,"def":416,"spa":116,"spd":176,"spe":176},"moves":["Roost"],"baseAbility":"Sturdy","item":"Leftovers"}]}}',
      "|switch|p1a: Skarmory|Skarmory|334/334",
      "|switch|p2a: Great Tusk|Great Tusk|100/100",
      "|turn|1",
      "|move|p2a: Great Tusk|Close Combat|p1a: Skarmory",
      "|-damage|p1a: Skarmory|180/334",
      "|-crit|p1a: Skarmory",
    ].join("\n"),
  );
  const tuskAfterCrit = predictPokemonSets(9, state3.oppTeam[0], tuskCandidates);
  assert.equal(tuskAfterCrit.sets[0].set.name, "Defensive");

  // Multi-hit moves (e.g. Scale Shot hitting 2+ times) must NOT record a misleading single-hit damage observation
  const state4 = createInitialBattleState("battle-gen9ou-dmg-ev-4");
  applyProtocolChunk(
    state4,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Skarmory, L100","condition":"334/334","active":true,"stats":{"atk":176,"def":416,"spa":116,"spd":176,"spe":176},"moves":["Roost"],"baseAbility":"Sturdy","item":"Leftovers"}]}}',
      "|switch|p1a: Skarmory|Skarmory|334/334",
      "|switch|p2a: Great Tusk|Great Tusk|100/100",
      "|turn|1",
      "|move|p2a: Great Tusk|Scale Shot|p1a: Skarmory",
      "|-damage|p1a: Skarmory|320/334",
      "|-damage|p1a: Skarmory|306/334",
    ].join("\n"),
  );
  assert.equal(state4.oppTeam[0].damageObservations.length, 0);
});

test("credits [of] Rocky Helmet holder correctly and infers Choice Scarf from speed against boosted/fast mons", () => {
  const landoCandidates = [
    {
      id: "lando::helmet",
      name: "Rocky Helmet Pivot",
      priorWeight: 0.75,
      level: 100,
      items: ["Rocky Helmet"],
      abilities: ["Intimidate"],
      teraTypes: ["Water"],
      nature: "Impish",
      evs: { hp: 252, atk: 0, def: 252, spa: 0, spd: 4, spe: 0 },
      ivs: {},
      moveSlots: [["Earthquake"], ["U-turn"], ["Stealth Rock"], ["Taunt"]],
    },
    {
      id: "lando::scarf",
      name: "Choice Scarf",
      priorWeight: 0.25,
      level: 100,
      items: ["Choice Scarf"],
      abilities: ["Intimidate"],
      teraTypes: ["Ground"],
      nature: "Jolly",
      evs: { hp: 0, atk: 252, def: 0, spa: 0, spd: 4, spe: 252 },
      ivs: {},
      moveSlots: [["Earthquake"], ["U-turn"], ["Stone Edge"], ["Rock Slide"]],
    },
  ];

  const state = createInitialBattleState("battle-gen9championsnationaldex-lando");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9 Champions] National Dex",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Landorus-Therian, M","condition":"382/382","active":true,"stats":{"atk":326,"def":279,"spa":221,"spd":196,"spe":218},"moves":["U-turn","Earthquake"],"baseAbility":"Intimidate","item":"Rocky Helmet"},{"details":"Blaziken, M","condition":"301/301","active":false,"stats":{"atk":372,"def":176,"spa":230,"spd":176,"spe":259},"moves":["Flare Blitz","Close Combat","Protect","Swords Dance"],"baseAbility":"Speed Boost","item":"Life Orb"}]}}',
      "|switch|p1a: Landorus|Landorus-Therian, M|382/382",
      "|switch|p2a: Landorus|Landorus-Therian, M|100/100",
      "|-ability|p1a: Landorus|Intimidate|boost",
      "|-unboost|p2a: Landorus|atk|1",
      "|turn|1",
      "|move|p2a: Landorus|U-turn|p1a: Landorus",
      "|-damage|p1a: Landorus|359/382",
      "|-damage|p2a: Landorus|84/100|[from] item: Rocky Helmet|[of] p1a: Landorus",
      "|switch|p2a: Zamazenta|Zamazenta|100/100",
    ].join("\n"),
  );

  const oppLando = state.oppTeam.find((m) => m.species === "Landorus-Therian");
  const myLando = state.sideTeams.p1.find((m) => m.species === "Landorus-Therian");
  assert.equal(myLando.item, "Rocky Helmet");
  assert.equal(oppLando.item, undefined);

  // Switch Blaziken in (+1 Spe -> 388 effective Spe), opponent Landorus moves first -> proves Choice Scarf
  applyProtocolChunk(
    state,
    [
      "|switch|p1a: Blaziken|Blaziken, M|301/301",
      "|-boost|p1a: Blaziken|spe|1",
      "|switch|p2a: Landorus|Landorus-Therian, M|84/100",
      "|turn|2",
      "|move|p2a: Landorus|Rock Slide|p1a: Blaziken",
      "|-damage|p1a: Blaziken|161/301",
      "|move|p1a: Blaziken|Flare Blitz|p2a: Landorus",
      "|-damage|p2a: Landorus|12/100",
    ].join("\n"),
  );

  const pred = predictPokemonSets(9, oppLando, landoCandidates, null, [], { formatId: state.formatId });
  assert.equal(pred.sets[0].set.name, "Choice Scarf");
  assert.equal(pred.items[0].value, "Choice Scarf");

  // Also works even when only non-Scarf sets exist in the tier dataset
  const unlistedScarf = predictPokemonSets(9, oppLando, [landoCandidates[0]], null, [], { formatId: state.formatId });
  assert.equal(unlistedScarf.sets[0].set.items[0], "Choice Scarf");
  assert.equal(unlistedScarf.sets[0].set.nature, "Jolly");
});

test("uses Pikalytics-style usage stats for non-Randbats move/item/spread probabilities and updates on clues", async () => {
  const flatParsed = parseUsageStatsJson("gen9ou", {
    pokemon: {
      Gholdengo: {
        abilities: { "Good as Gold": 1 },
        items: { "Choice Scarf": 0.45, "Air Balloon": 0.35 },
        moves: { "Shadow Ball": 0.92, "Make It Rain": 0.96, Trick: 0.44, Recover: 0.51 },
        spreads: { "Timid:0/0/0/252/4/252": 0.6 },
        teraTypes: { Steel: 0.5, Fairy: 0.4 },
      },
    },
  });
  assert.equal(flatParsed.bySpecies.get("gholdengo").spreads[0].nature, "Timid");
  assert.equal(flatParsed.bySpecies.get("gholdengo").spreads[0].evs.spe, 252);

  const provider = new FormatSetProvider({
    baseUrl: "http://offline.local/api",
    fetcher: async (url) => {
      if (url.endsWith("/stats/gen9ou.json")) {
        return new Response(
          JSON.stringify({
            pokemon: {
              "Landorus-Therian": {
                raw: 1000,
                abilities: { Intimidate: 1000 },
                items: { "Rocky Helmet": 480, "Choice Scarf": 340, Leftovers: 180 },
                moves: { Earthquake: 940, "U-turn": 860, "Stealth Rock": 680, "Stone Edge": 220 },
                spreads: {
                  Impish: { "252/0/164/0/0/92": 0.48 },
                  Jolly: { "0/252/0/0/4/252": 0.34 },
                },
                teraTypes: { Water: 0.55, Steel: 0.3 },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    },
  });

  await provider.loadFormat("gen9ou");
  const state = createInitialBattleState("battle-gen9ou-usage");
  applyProtocolChunk(state, ["|tier|[Gen 9] OU", "|switch|p2a: Landorus|Landorus-Therian, M|100/100"].join("\n"));

  const lando = state.oppTeam[0];
  const usageStats = provider.getStatsForSpecies("gen9ou", lando.species);
  const candidates = provider.getSetsForSpecies("gen9ou", lando.species, lando.level, lando.moves);
  const initialPred = predictPokemonSets(9, lando, candidates, null, [], { formatId: "gen9ou", usageStats });

  // Turn 0 shows real ladder usage % instead of naive 25% slashes
  assert.ok(Math.abs(initialPred.moves.find((m) => m.value === "Earthquake").probability - 0.94) < 0.01);
  assert.ok(Math.abs(initialPred.moves.find((m) => m.value === "U-turn").probability - 0.86) < 0.01);
  assert.ok(Math.abs(initialPred.moves.find((m) => m.value === "Stone Edge").probability - 0.22) < 0.01);
  assert.equal(initialPred.items[0].value, "Rocky Helmet");
  assert.equal(initialPred.sets[0].set.nature, "Impish");
  assert.equal(initialPred.sets[0].set.evs.def, 164);

  // Using 2 moves rules out Choice Scarf and shifts item odds cleanly
  applyProtocolChunk(state, ["|move|p2a: Landorus|Earthquake|p1a: Great Tusk", "|move|p2a: Landorus|U-turn|p1a: Great Tusk"].join("\n"));
  const afterMoves = predictPokemonSets(9, lando, candidates, null, [], { formatId: "gen9ou", usageStats });
  assert.equal(afterMoves.moves.find((m) => m.value === "Earthquake").probability, 1);
  assert.ok(!afterMoves.items.some((i) => i.value === "Choice Scarf"));
  assert.ok(afterMoves.items[0].value === "Rocky Helmet" && afterMoves.items[0].probability > 0.65);
});
