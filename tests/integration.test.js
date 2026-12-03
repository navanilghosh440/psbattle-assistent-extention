import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { calculateMatchups } from "../src/core/damage-calc.js";
import { applyProtocolChunk, createInitialBattleState } from "../src/core/protocol-parser.js";
import { predictPokemonSets } from "../src/core/set-predictor.js";
import { FormatSetProvider } from "../src/core/set-provider.js";

const offlineSetsRaw = JSON.parse(
  await readFile(new URL("../sim/fixtures/sets-offline.json", import.meta.url), "utf8"),
);
const battleOu = JSON.parse(
  await readFile(new URL("../sim/fixtures/battle-ou.json", import.meta.url), "utf8"),
);
const battleRand = JSON.parse(
  await readFile(new URL("../sim/fixtures/battle-randbats.json", import.meta.url), "utf8"),
);

function createOfflineProvider() {
  return new FormatSetProvider({
    baseUrl: "http://offline.local/api",
    fetcher: async (url) => {
      const format = url.split("/").pop()?.replace(".json", "") ?? "";
      const payload = url.includes("/randbats/")
        ? offlineSetsRaw.randbats[format]
        : offlineSetsRaw.sets[format];
      if (!payload) return new Response(null, { status: 404 });
      return new Response(JSON.stringify(payload), { status: 200 });
    },
  });
}

test("end-to-end replay of Gen 9 OU offline fixture converges on opponent sets and calcs", async () => {
  const provider = createOfflineProvider();
  const state = createInitialBattleState(battleOu.id);

  for (const step of battleOu.steps) {
    applyProtocolChunk(state, step.chunk);
  }

  const index = await provider.loadFormat(state.formatId);
  assert.ok(index);
  assert.equal(state.oppTeam.length, 4);

  const tusk = state.oppTeam.find((m) => m.species === "Great Tusk");
  assert.ok(tusk);
  const tuskPred = predictPokemonSets(
    state.gen,
    tusk,
    provider.getSetsForSpecies(state.formatId, tusk.species, tusk.level, tusk.moves),
  );
  assert.equal(tuskPred.sets[0].set.name, "Bulky Utility (Leftovers)");
  assert.ok(tuskPred.sets[0].probability > 0.98);

  const myActive = state.myTeam.find((m) => m.active);
  assert.ok(myActive);
  const calcs = calculateMatchups(state, myActive, tuskPred, 2);
  assert.ok(calcs.length >= 1);
  assert.ok(calcs[0].myMovesToOpp.length > 0);
  assert.ok(calcs[0].oppMovesToMe.length > 0);
});

test("end-to-end replay of Gen 9 Random Battle offline fixture works with randbats loader", async () => {
  const provider = createOfflineProvider();
  const state = createInitialBattleState(battleRand.id);

  for (const step of battleRand.steps) {
    applyProtocolChunk(state, step.chunk);
  }

  const index = await provider.loadFormat(state.formatId);
  assert.ok(index);

  const dnite = state.oppTeam.find((m) => m.species === "Dragonite");
  assert.ok(dnite);
  const pred = predictPokemonSets(
    state.gen,
    dnite,
    provider.getSetsForSpecies(state.formatId, dnite.species, dnite.level, dnite.moves),
  );
  assert.equal(pred.sets[0].set.name, "Dragon Dance Sweeper");
  assert.ok(pred.sets[0].probability > 0.95);
});
