import assert from "node:assert/strict";
import test from "node:test";
import { applyProtocolChunk, createInitialBattleState } from "../src/core/protocol-parser.js";

test("parses tier, request team, opponent switches, moves, hazards, and tera", () => {
  const state = createInitialBattleState("battle-gen9ou-12345");

  applyProtocolChunk(
    state,
    [
      "|init|battle",
      "|tier|[Gen 9] OU",
      "|poke|p2|Great Tusk|",
      "|poke|p2|Dragapult, F|",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Gholdengo","condition":"315/315","active":true,"stats":{"atk":140,"def":226,"spa":365,"spd":218,"spe":267},"moves":["Make It Rain","Shadow Ball","Recover","Nasty Plot"],"baseAbility":"Good as Gold","item":"Air Balloon","teraType":"Fairy"}]}}',
      "|switch|p1a: Gholdengo|Gholdengo|315/315",
      "|switch|p2a: Great Tusk|Great Tusk|100/100",
      "|turn|1",
      "|move|p2a: Great Tusk|Rapid Spin|p1a: Gholdengo",
      "|move|p2a: Great Tusk|Stealth Rock|p1a: Gholdengo",
      "|-sidestart|p1: Alice|move: Stealth Rock",
      "|-terastallize|p2a: Great Tusk|Steel",
      "|-heal|p2a: Great Tusk|100/100|[from] item: Leftovers",
    ].join("\n"),
  );

  assert.equal(state.gen, 9);
  assert.equal(state.formatId, "gen9ou");
  assert.equal(state.mySide, "p1");
  assert.equal(state.oppSide, "p2");
  assert.equal(state.turn, 1);
  assert.equal(state.sides.p1.stealthRock, true);

  const tusk = state.oppTeam.find((m) => m.species === "Great Tusk");
  assert.ok(tusk);
  assert.deepEqual(tusk.moves, ["Rapid Spin", "Stealth Rock"]);
  assert.equal(tusk.hasUsedMultipleMoves, true);
  assert.equal(tusk.item, "Leftovers");
  assert.equal(tusk.terastallized, true);
  assert.equal(tusk.teraType, "Steel");
});

test("buffers |poke| entries when player is p2 and |request| arrives later", () => {
  const state = createInitialBattleState("battle-gen9ou-99");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      "|poke|p1|Kingambit, M|",
      "|poke|p2|Dragapult, F|",
      '|request|{"side":{"id":"p2","pokemon":[{"details":"Dragapult, F","condition":"317/317","active":true,"stats":{"atk":248,"def":186,"spa":299,"spd":187,"spe":421},"moves":["Shadow Ball"]}]}}',
    ].join("\n"),
  );

  assert.equal(state.mySide, "p2");
  assert.equal(state.oppSide, "p1");
  assert.deepEqual(
    state.oppTeam.map((m) => m.species),
    ["Kingambit"],
  );
});

test("ignores priority moves when inferring opponent speed", () => {
  const state = createInitialBattleState("battle-gen9ou-100");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Dragapult, M","condition":"317/317","active":true,"stats":{"atk":248,"def":186,"spa":299,"spd":187,"spe":421},"moves":["Shadow Ball"]}]}}',
      "|switch|p1a: Dragapult|Dragapult, M|317/317",
      "|switch|p2a: Kingambit|Kingambit, M|100/100",
      "|turn|1",
      "|move|p2a: Kingambit|Sucker Punch|p1a: Dragapult",
      "|move|p1a: Dragapult|Shadow Ball|p2a: Kingambit",
    ].join("\n"),
  );

  assert.deepEqual(state.oppTeam[0].speedGreaterThan, []);
});

test("flags hazard damage on opponent switch-in when item was not knocked off", () => {
  const state = createInitialBattleState("battle-gen9ou-12346");
  applyProtocolChunk(
    state,
    [
      "|tier|[Gen 9] OU",
      '|request|{"side":{"id":"p1","pokemon":[{"details":"Great Tusk","condition":"400/400","active":true,"stats":{"atk":300,"def":300,"spa":100,"spd":150,"spe":220},"moves":["Stealth Rock"]}]}}',
      "|switch|p2a: Dragapult|Dragapult, M|100/100",
      "|-damage|p2a: Dragapult|88/100|[from] Stealth Rock",
    ].join("\n"),
  );

  assert.equal(state.oppTeam[0].hpPercent, 88);
  assert.equal(state.oppTeam[0].tookHazardDamageWithoutKnockOff, true);
});
