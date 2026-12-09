/**
 * Flow Step 3/5 — Set Fetching & Live Prediction (`sets.js`)
 * 1. Downloads & caches format data (Smogon sets, Random Battle pools, Pikalytics usage stats).
 * 2. Eliminates impossible items/abilities from revealed battle clues.
 * 3. Scores sets, EV spreads, and move probabilities using usage odds, speed, and damage rolls.
 */

import { calcStat, calculate, Field, Generations, Move, Pokemon, Side, toID } from "@smogon/calc";

const asArray = (val) => (val == null ? [] : Array.isArray(val) ? val : [val]);
const cleanSpeciesName = (species) => species.replace(/-\*$/, "").trim() || "Bulbasaur";
const EV_STAT_ORDER = ["hp", "atk", "def", "spa", "spd", "spe"];

const CHOICE_ITEMS = new Set(["choiceband", "choicespecs", "choicescarf"]);
const PRIMAL_ORBS = { groudonprimal: "redorb", kyogreprimal: "blueorb" };
const evRangeCache = new WeakMap();
const IGNORED_DAMAGE_MOVES = new Set([
  "seismictoss", "nightshade", "superfang", "naturesmadness", "ruination", "sonicboom",
  "dragonrage", "endeavor", "counter", "mirrorcoat", "metalburst", "bide", "psywave",
  "finalgambit", "guardianofalola", "fissure", "sheercold", "guillotine", "horndrill",
  "storedpower", "powertrip", "lastrespects",
]);
const ARCHETYPE_SPREADS = [
  { label: "Fast Phys", nature: "Jolly", bias: "phys", evs: { hp: 0, atk: 252, def: 0, spa: 0, spd: 4, spe: 252 } },
  { label: "Adamant Phys", nature: "Adamant", bias: "phys", evs: { hp: 0, atk: 252, def: 0, spa: 0, spd: 4, spe: 252 } },
  { label: "Fast Spec", nature: "Timid", bias: "spec", evs: { hp: 0, atk: 0, def: 0, spa: 252, spd: 4, spe: 252 } },
  { label: "Modest Spec", nature: "Modest", bias: "spec", evs: { hp: 0, atk: 0, def: 0, spa: 252, spd: 4, spe: 252 } },
  { label: "Bulky Phys", nature: "Adamant", bias: "phys", evs: { hp: 252, atk: 252, def: 0, spa: 0, spd: 4, spe: 0 } },
  { label: "Bulky Spec", nature: "Modest", bias: "spec", evs: { hp: 252, atk: 0, def: 0, spa: 252, spd: 4, spe: 0 } },
  { label: "Phys Def", nature: "Bold", bias: "spec", evs: { hp: 252, atk: 0, def: 252, spa: 0, spd: 4, spe: 0 } },
  { label: "Phys Def", nature: "Impish", bias: "phys", evs: { hp: 252, atk: 0, def: 252, spa: 0, spd: 4, spe: 0 } },
  { label: "SpD Wall", nature: "Calm", bias: "spec", evs: { hp: 252, atk: 0, def: 4, spa: 0, spd: 252, spe: 0 } },
  { label: "SpD Wall", nature: "Careful", bias: "phys", evs: { hp: 252, atk: 0, def: 4, spa: 0, spd: 252, spe: 0 } },
];

const FUNCTIONAL_FORME_SUFFIX_RE =
  /^(Alola|Galar|Hisui|Paldea|Mega|Mega-[XYZ]|Primal|Gmax|Origin|Therian|Wash|Heat|Mow|Frost|Fan|Rapid-Strike|Single-Strike|Wellspring|Hearthflame|Cornerstone|Attack|Defense|Speed|Sky|Black|White|Resolute|Dusk|Dawn|Dawn-Wings|Dusk-Mane|Ultra|Midnight|Low-Key|School|Blade|Shield|Ash|Complete|10%|10|Shadow|Ice|Crowned|Busted|Noice|Hangry|Hero|Stellar|Terastal|Roaring|Unbound|F|Female|M|Male)$/i;

/**
 * Overwrites a @smogon/calc Pokemon's stats with exact Showdown |request| values
 * and preserves them across the .clone() calls made internally by calculate().
 */
export function preserveExactPokemonStats(p, maxHp, curHp, stats) {
  if (maxHp > 0) {
    p.rawStats.hp = p.stats.hp = maxHp;
    p.originalCurHP = Math.max(1, Math.min(maxHp, curHp ?? maxHp));
  }
  for (const s of ["atk", "def", "spa", "spd", "spe"]) {
    if (stats?.[s] > 0) p.rawStats[s] = p.stats[s] = stats[s];
  }
  const origClone = p.clone;
  p.clone = function cloneWithExactStats() {
    const cloned = origClone.call(this);
    cloned.rawStats = { ...this.rawStats };
    cloned.stats = { ...this.stats };
    cloned.originalCurHP = this.originalCurHP;
    cloned.clone = p.clone;
    return cloned;
  };
}

// ============================================================================
// SECTION 1: Fetching & Parsing Format Data (Smogon, Randbats, Pikalytics Usage)
// ============================================================================

export function parseSmogonSetsJson(formatId, json) {
  const bySpecies = new Map();
  const defaultLevel = formatId.includes("vgc") || formatId.includes("bss") ? 50 : 100;

  for (const [speciesName, setsObj] of Object.entries(json)) {
    const entries = setsObj && typeof setsObj === "object" ? Object.entries(setsObj) : [];
    if (!entries.length) continue;

    const rawWeights = entries.map((_, i) => 1 / (1 + i * 0.35));
    const total = rawWeights.reduce((a, b) => a + b, 0) || 1;

    bySpecies.set(
      toID(speciesName),
      entries.map(([name, raw], i) => {
        const items = asArray(raw.item).filter(Boolean);
        return {
          id: `${toID(speciesName)}::${name}`,
          name,
          priorWeight: rawWeights[i] / total,
          level: raw.level ?? defaultLevel,
          items: items.length ? items : ["Leftovers"],
          abilities: asArray(raw.ability).filter(Boolean),
          teraTypes: asArray(raw.teraType ?? raw.teratypes).filter(Boolean),
          nature: asArray(raw.nature)[0] ?? "Hardy",
          evs: Array.isArray(raw.evs) ? (raw.evs[0] ?? {}) : (raw.evs ?? {}),
          ivs: raw.ivs ?? {},
          moveSlots: (raw.moves ?? []).slice(0, 4).map((slot) => asArray(slot).filter(Boolean)),
        };
      }),
    );
  }
  return { formatId, bySpecies };
}

export function parseRandbatsJson(formatId, json) {
  const bySpecies = new Map();
  const defaultEvs = { hp: 85, atk: 85, def: 85, spa: 85, spd: 85, spe: 85 };
  const defaultIvs = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };

  for (const [speciesName, entry] of Object.entries(json)) {
    if (!entry || typeof entry !== "object") continue;
    const baseLevel = entry.level ?? 80;
    const roles = entry.roles ? Object.entries(entry.roles) : [["Random Battle", { weight: 1 }]];
    const weights = roles.map(([, r]) => (typeof r.weight === "number" && r.weight > 0 ? r.weight : 1));
    const total = weights.reduce((a, b) => a + b, 0) || 1;

    bySpecies.set(
      toID(speciesName),
      roles.map(([name, role], i) => {
        const pool = role.moves ?? entry.moves ?? [];
        return {
          id: `${toID(speciesName)}::${name}`,
          name,
          priorWeight: weights[i] / total,
          level: role.level ?? baseLevel,
          items: (role.items?.length ? role.items : entry.items) ?? [],
          abilities: (role.abilities?.length ? role.abilities : entry.abilities) ?? [],
          teraTypes: (role.teraTypes?.length ? role.teraTypes : entry.teraTypes) ?? [],
          nature: "Hardy",
          evs: { ...defaultEvs, ...entry.evs, ...role.evs },
          ivs: role.ivs ?? defaultIvs,
          moveSlots: pool.length ? [pool] : [],
        };
      }),
    );
  }
  return { formatId, bySpecies };
}

function parseEvsAndNature(rawKey, nestedNature) {
  let nature = nestedNature || "Hardy";
  let evPart = String(rawKey ?? "").trim();
  if (!nestedNature && evPart.includes(":")) {
    const idx = evPart.indexOf(":");
    const left = evPart.slice(0, idx).trim();
    const right = evPart.slice(idx + 1).trim();
    if (/^\d+\/\d+\/\d+\/\d+\/\d+\/\d+$/.test(right)) {
      nature = left || "Hardy";
      evPart = right;
    }
  }
  const slashMatch = evPart.match(/^(\d+)\/(\d+)\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/);
  if (slashMatch) {
    const evs = {};
    EV_STAT_ORDER.forEach((s, i) => {
      evs[s] = Number(slashMatch[i + 1]) || 0;
    });
    return { nature, evs };
  }
  const natMatch = evPart.match(/Nature:\s*([A-Za-z]+)/i);
  if (natMatch) nature = natMatch[1];
  const evs = { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
  let foundAny = false;
  for (const s of EV_STAT_ORDER) {
    const m = evPart.match(new RegExp(`\\b${s}\\s*:\\s*(\\d+)`, "i"));
    if (m) {
      evs[s] = Number(m[1]) || 0;
      foundAny = true;
    }
  }
  return foundAny ? { nature, evs } : null;
}

function normalizeUsageMap(rawMap, divisor = 0) {
  if (!rawMap || typeof rawMap !== "object") return new Map();
  const entries = Object.entries(rawMap)
    .map(([name, v]) => [name, Number(v)])
    .filter(([name, v]) => name && !/^(nothing|none|no item)$/i.test(name.trim()) && Number.isFinite(v) && v > 0);
  if (!entries.length) return new Map();

  const sum = entries.reduce((acc, [, v]) => acc + v, 0);
  const maxVal = entries.reduce((m, [, v]) => Math.max(m, v), 0);
  const scale = divisor > 0 ? divisor : maxVal <= 1 ? 1 : sum <= 100.5 ? 100 : sum;

  const out = new Map();
  for (const [name, val] of entries) {
    const frac = Math.min(1, val / (scale || 1));
    const id = toID(name);
    if (!id) continue;
    const prev = out.get(id);
    if (prev) prev.frac = Math.min(1, prev.frac + frac);
    else out.set(id, { name, frac });
  }
  return out;
}

export function parseUsageStatsJson(formatId, json) {
  const bySpecies = new Map();
  if (!json || typeof json !== "object") return { formatId, bySpecies };
  const speciesDict = json.pokemon ?? json.data ?? json;
  if (!speciesDict || typeof speciesDict !== "object") return { formatId, bySpecies };

  for (const [speciesName, raw] of Object.entries(speciesDict)) {
    if (speciesName === "info" || speciesName === "metagame" || !raw || typeof raw !== "object") continue;
    const abRaw = raw.abilities ?? {};
    const itemRaw = raw.items ?? {};
    const abSum = Object.values(abRaw).reduce((a, b) => a + (Number(b) > 0 ? Number(b) : 0), 0);
    const itemSum = Object.values(itemRaw).reduce((a, b) => a + (Number(b) > 0 ? Number(b) : 0), 0);
    const moveRaw = raw.moves ?? {};
    const moveEntries = Object.entries(moveRaw).filter(([, v]) => Number(v) > 0);
    const moveMax = moveEntries.reduce((m, [, v]) => Math.max(m, Number(v)), 0);
    const moveSum = moveEntries.reduce((a, [, v]) => a + Number(v), 0);

    const sampleCount =
      Number(raw.raw) > 0 && moveMax > 100
        ? Math.max(abSum, itemSum, moveMax)
        : moveMax <= 1 && moveSum <= 4.05
          ? 1
          : abSum > 1.5
            ? abSum
            : itemSum > 1.5
              ? itemSum
              : moveMax <= 100 && moveSum <= 405
                ? 100
                : Math.max(moveMax, moveSum / 4);

    const abilities = normalizeUsageMap(abRaw, abSum > 1.05 ? abSum : 0);
    const items = normalizeUsageMap(itemRaw, itemSum > 1.05 ? itemSum : 0);
    const teraRaw = raw.teraTypes ?? raw.teratypes ?? {};
    const teraSum = Object.values(teraRaw).reduce((a, b) => a + (Number(b) > 0 ? Number(b) : 0), 0);
    const teraTypes = normalizeUsageMap(teraRaw, teraSum > 1.05 ? teraSum : 0);
    const moves = normalizeUsageMap(moveRaw, sampleCount);

    const spreadRows = [];
    for (const [k, v] of Object.entries(raw.spreads ?? {})) {
      if (v && typeof v === "object") {
        for (const [evStr, weight] of Object.entries(v)) {
          const parsed = parseEvsAndNature(evStr, k);
          if (parsed && Number(weight) > 0) spreadRows.push({ ...parsed, rawWeight: Number(weight) });
        }
      } else if (Number(v) > 0) {
        const parsed = parseEvsAndNature(k);
        if (parsed) spreadRows.push({ ...parsed, rawWeight: Number(v) });
      }
    }
    const spreadTotal = spreadRows.reduce((a, x) => a + x.rawWeight, 0) || 1;
    const spreads = spreadRows
      .map((x) => ({ nature: x.nature, evs: x.evs, frac: x.rawWeight / spreadTotal }))
      .sort((a, b) => b.frac - a.frac)
      .slice(0, 12);

    if (moves.size || items.size || abilities.size || spreads.length) {
      bySpecies.set(toID(speciesName), { abilities, items, teraTypes, moves, spreads });
    }
  }
  return { formatId, bySpecies };
}

function inferLockedFormeItems(species) {
  const clean = cleanSpeciesName(species);
  if (/^Groudon-Primal$/i.test(clean)) return ["Red Orb"];
  if (/^Kyogre-Primal$/i.test(clean)) return ["Blue Orb"];
  const megaMatch = clean.match(/^(.+)-Mega(?:-([XYZ]))?$/i);
  if (!megaMatch || /^Rayquaza$/i.test(megaMatch[1])) return null;

  const baseId = toID(megaMatch[1]);
  const suffix = megaMatch[2]?.toUpperCase();
  for (const item of Generations.get(9).items) {
    if (!item.megaEvolves || toID(item.megaEvolves) !== baseId) continue;
    if (suffix && item.name.toUpperCase().endsWith(` ${suffix}`)) return [item.name];
    if (!suffix && !/\s[XYZ]$/i.test(item.name)) return [item.name];
  }
  return ["Mega Stone"];
}

function getKnownCalcAbilities(species) {
  const clean = cleanSpeciesName(species);
  const spec = Generations.get(9).species.get(toID(clean));
  if (!spec?.abilities) return [];
  return Array.from(new Set(Object.values(spec.abilities).filter(Boolean)));
}

export function buildFallbackSets(species, level, observedMoves = [], dexAbilities = []) {
  const lockedItems = inferLockedFormeItems(species);
  const fallbackAbilities = dexAbilities.length ? dexAbilities : getKnownCalcAbilities(species);
  return [
    {
      id: `${toID(cleanSpeciesName(species))}::Generic`,
      name: "Standard (Unlisted)",
      priorWeight: 1,
      level,
      items: lockedItems ?? ["Leftovers", "Heavy-Duty Boots", "Choice Scarf"],
      abilities: fallbackAbilities,
      teraTypes: [],
      nature: "Hardy",
      evs: { hp: 84, atk: 84, def: 84, spa: 84, spd: 84, spe: 84 },
      ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
      moveSlots: observedMoves.map((m) => [m]),
    },
  ];
}

function findCosmeticBaseSets(index, clean) {
  const id = toID(clean);
  const gen = Generations.get(9);
  const spec = gen.species.get(id);
  if (spec?.baseSpecies && toID(spec.baseSpecies) !== id) {
    const suffix = clean.slice(spec.baseSpecies.length).replace(/^-/, "");
    const baseSpec = gen.species.get(toID(spec.baseSpecies));
    const sameProfile =
      baseSpec &&
      !FUNCTIONAL_FORME_SUFFIX_RE.test(suffix) &&
      JSON.stringify(spec.types) === JSON.stringify(baseSpec.types) &&
      JSON.stringify(spec.baseStats) === JSON.stringify(baseSpec.baseStats);
    if (sameProfile) {
      const hit = index.bySpecies.get(toID(spec.baseSpecies));
      if (hit && (!Array.isArray(hit) || hit.length > 0)) return hit;
    }
  }
  if (!spec && clean.includes("-")) {
    const parts = clean.split("-");
    for (let i = parts.length - 1; i >= 1; i--) {
      const suffix = parts.slice(i).join("-");
      if (FUNCTIONAL_FORME_SUFFIX_RE.test(suffix)) continue;
      const prefix = parts.slice(0, i).join("-");
      const hit = index.bySpecies.get(toID(prefix));
      if (hit && (!Array.isArray(hit) || hit.length > 0)) return hit;
    }
  }
  return null;
}

export class FormatSetProvider {
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl ?? "https://data.pkmn.cc").replace(/\/+$/, "");
    this.fetcher = options.fetcher ?? ((url) => fetch(url));
    this.maxCachedFormats = options.maxCachedFormats ?? 3;
    this.cache = new Map();
    this.inFlight = new Map();
  }

  setBaseUrl(url) {
    const normalized = url.replace(/\/+$/, "");
    if (normalized !== this.baseUrl) {
      this.baseUrl = normalized;
      this.cache.clear();
      this.inFlight.clear();
    }
  }

  getCachedFormat(formatId) {
    return this.cache.get(toID(formatId));
  }

  seedFormat(index) {
    const id = toID(index.formatId);
    if (this.cache.size >= this.maxCachedFormats && !this.cache.has(id)) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
    }
    this.cache.set(id, index);
  }

  async loadFormat(rawFormatId) {
    const formatId = toID(rawFormatId);
    if (!formatId) return null;
    const cached = this.cache.get(formatId);
    if (cached) return cached;
    const pending = this.inFlight.get(formatId);
    if (pending) return pending;

    const promise = this.fetchFormatInternal(formatId).finally(() => this.inFlight.delete(formatId));
    this.inFlight.set(formatId, promise);
    return promise;
  }

  async fetchFormatInternal(formatId) {
    const isRandbat = formatId.includes("random");
    const urls = isRandbat
      ? [`${this.baseUrl}/randbats/${formatId}.json`, `${this.baseUrl}/sets/${formatId}.json`]
      : [`${this.baseUrl}/sets/${formatId}.json`, `${this.baseUrl}/randbats/${formatId}.json`];

    let resultIndex = null;
    for (const url of urls) {
      try {
        const res = await this.fetcher(url);
        if (!res.ok) continue;
        const json = await res.json();
        const parsed = url.includes("/randbats/")
          ? parseRandbatsJson(formatId, json)
          : parseSmogonSetsJson(formatId, json);
        if (parsed.bySpecies.size > 0) {
          resultIndex = parsed;
          break;
        }
      } catch {
        // Offline or unsupported format: try next endpoint or fall back cleanly
      }
    }

    if (!isRandbat) {
      try {
        const statsRes = await this.fetcher(`${this.baseUrl}/stats/${formatId}.json`);
        if (statsRes?.ok) {
          const statsJson = await statsRes.json();
          const parsedStats = parseUsageStatsJson(formatId, statsJson);
          if (parsedStats.bySpecies.size > 0) {
            if (!resultIndex) resultIndex = { formatId, bySpecies: new Map() };
            resultIndex.statsBySpecies = parsedStats.bySpecies;
          }
        }
      } catch {
        // Stats endpoint optional when offline or unavailable
      }
    }

    if (resultIndex) {
      this.seedFormat(resultIndex);
      return resultIndex;
    }
    return null;
  }

  lookupInMap(map, species, fallbackSpecies = null) {
    if (!map) return null;
    const clean = cleanSpeciesName(species);
    const direct = map.get(toID(clean));
    if (direct !== undefined) return direct;

    if (species.endsWith("-*")) {
      const prefix = toID(species.slice(0, -2));
      for (const [key, val] of map.entries()) {
        if (key.startsWith(prefix)) return val;
      }
    }

    const cosmeticHit = findCosmeticBaseSets({ bySpecies: map }, clean);
    if (cosmeticHit !== null) return cosmeticHit;

    if (fallbackSpecies && toID(cleanSpeciesName(fallbackSpecies)) !== toID(clean)) {
      const fallbackDirect = map.get(toID(cleanSpeciesName(fallbackSpecies)));
      if (fallbackDirect !== undefined) return fallbackDirect;
    }
    return null;
  }

  getStatsForSpecies(formatId, species, fallbackSpecies = null) {
    const index = this.cache.get(toID(formatId));
    return this.lookupInMap(index?.statsBySpecies, species, fallbackSpecies) ?? null;
  }

  getSetsForSpecies(formatId, species, level, observedMoves = [], fallbackSpecies = null, dexAbilities = []) {
    const index = this.cache.get(toID(formatId));
    if (!index) return buildFallbackSets(species, level, observedMoves, dexAbilities);
    const hit = this.lookupInMap(index.bySpecies, species, fallbackSpecies);
    if (Array.isArray(hit) && hit.length) return hit;
    return buildFallbackSets(species, level, observedMoves, dexAbilities);
  }
}

// ============================================================================
// SECTION 2: Battle Clue Disproof & User Notes Reconciliation
// ============================================================================

const isStoneLockedMega = (species) =>
  Boolean(species && /-Mega(-[XYZ])?$/i.test(species) && !/^Rayquaza-Mega$/i.test(species));

export function isItemDisproven(pokemon, rawItem) {
  if (!pokemon || pokemon.itemRemoved) return false;
  const id = toID(rawItem);
  if (!id) return false;
  if (isStoneLockedMega(pokemon.species)) {
    const calcItem = Generations.get(9).items.get(id);
    if (calcItem && !calcItem.megaEvolves) return true;
  }
  const requiredOrb = PRIMAL_ORBS[toID(pokemon.species)];
  if (requiredOrb && id !== requiredOrb) return true;
  if (pokemon.disprovedItems?.includes(id)) return true;
  if (CHOICE_ITEMS.has(id) && pokemon.hasUsedMultipleMoves) return true;
  if (id === "assaultvest" && pokemon.hasUsedStatusMove) return true;
  if (id === "heavydutyboots" && pokemon.tookHazardDamageWithoutKnockOff) return true;
  return false;
}

export function isAbilityDisproven(pokemon, rawAbility) {
  if (!pokemon || pokemon.ability) return false;
  const id = toID(rawAbility);
  return Boolean(id && pokemon.disprovedAbilities?.includes(id));
}

export function reconcileNotesWithClues(pokemon, rawNotes = {}) {
  const next = {
    pinnedMoves: Array.isArray(rawNotes.pinnedMoves) ? [...rawNotes.pinnedMoves] : [],
    lastObservedSpecies: pokemon.species,
  };
  if (rawNotes.species) next.species = rawNotes.species;
  if (rawNotes.item !== undefined) next.item = rawNotes.item;
  if (rawNotes.ability) next.ability = rawNotes.ability;
  if (rawNotes.teraType) next.teraType = rawNotes.teraType;
  if (rawNotes.evs) next.evs = { ...rawNotes.evs };
  if (rawNotes.nature) next.nature = rawNotes.nature;

  const cleared = [];

  if (next.species && rawNotes.lastObservedSpecies && toID(rawNotes.lastObservedSpecies) !== toID(pokemon.species)) {
    cleared.push(`Form updated to ${pokemon.species}`);
    delete next.species;
  }

  if (next.item !== undefined) {
    if (pokemon.item || pokemon.itemRemoved) {
      delete next.item;
    } else if (next.item && isItemDisproven(pokemon, next.item)) {
      cleared.push(`${next.item} disproven`);
      delete next.item;
    }
  }

  if (next.ability) {
    if (pokemon.ability) {
      delete next.ability;
    } else if (isAbilityDisproven(pokemon, next.ability)) {
      cleared.push(`${next.ability} disproven`);
      delete next.ability;
    }
  }

  if (next.teraType && pokemon.terastallized && pokemon.teraType) {
    delete next.teraType;
  }

  const confirmedMoveIds = new Set(pokemon.moves.map((m) => toID(m)));
  const seenPins = new Set();
  const maxPins = Math.max(0, 4 - pokemon.moves.length);
  next.pinnedMoves = next.pinnedMoves
    .filter((m) => {
      const id = toID(m);
      if (!id || confirmedMoveIds.has(id) || seenPins.has(id)) return false;
      seenPins.add(id);
      return true;
    })
    .slice(0, maxPins);

  return { notes: next, cleared };
}

function applyNotesToPokemon(pokemon, notes) {
  const hasNotes =
    notes &&
    (notes.item !== undefined || notes.ability || notes.teraType || notes.pinnedMoves?.length || notes.species);
  if (!hasNotes) return pokemon;

  return {
    ...pokemon,
    species: notes.species || pokemon.species,
    item: pokemon.item ?? (notes.item ? notes.item : undefined),
    itemRemoved: pokemon.itemRemoved || notes.item === "",
    ability: pokemon.ability ?? notes.ability ?? undefined,
    teraType: (pokemon.terastallized ? pokemon.teraType : undefined) ?? notes.teraType ?? pokemon.teraType,
    moves: [...pokemon.moves, ...(notes.pinnedMoves ?? [])],
  };
}

// ============================================================================
// SECTION 3: Real-Time Damage-Roll & Speed Verification
// ============================================================================

function resolveSpeedSpec(gen, species) {
  const clean = String(species ?? "").replace(/-\*$/, "").trim();
  const id = toID(clean);
  const direct = gen.species.get(id);
  if (direct) return direct;
  if (id === "aegislash") return gen.species.get("aegislashshield");
  if (clean.includes("-")) {
    const parts = clean.split("-");
    for (let i = parts.length - 1; i >= 1; i--) {
      const base = gen.species.get(toID(parts.slice(0, i).join("-")));
      if (base) return base;
    }
  }
  return undefined;
}

function getFallbackSpeciesAbilities(genNum, species, dexAbilities = []) {
  const list = dexAbilities.length
    ? dexAbilities
    : Object.values(resolveSpeedSpec(Generations.get(genNum), species)?.abilities ?? {});
  return Array.from(new Set(list.filter(Boolean)));
}

function calcObservedSetSpeed(gen, spec, set, obs, item) {
  let spe = calcStat(
    gen,
    "spe",
    spec.baseStats.spe,
    set.ivs?.spe ?? 31,
    set.evs?.spe ?? 0,
    set.level ?? 100,
    set.nature ?? "Hardy",
  );
  const b = obs.oppBoostSpe ?? 0;
  if (b > 0) spe = Math.floor((spe * (2 + b)) / 2);
  else if (b < 0) spe = Math.floor((spe * 2) / (2 - b));
  if (obs.oppBoostedSpe) spe = Math.floor(spe * 1.5);
  if (toID(item) === "choicescarf") spe = Math.floor(spe * 1.5);
  if (obs.oppTailwind) spe *= 2;
  if (obs.oppPar) spe = Math.floor(spe * (gen.num >= 7 ? 0.5 : 0.25));
  return spe;
}

function buildObsCalcSide(cond) {
  return new Side({
    isSR: cond?.stealthRock,
    spikes: cond?.spikes,
    isReflect: cond?.reflect,
    isLightScreen: cond?.lightScreen,
    isAuroraVeil: cond?.auroraVeil,
    isTailwind: cond?.tailwind,
  });
}

function buildObsPlayerPokemon(gen, mySnap) {
  const mySpec = resolveSpeedSpec(gen, mySnap?.species);
  if (!mySpec) return null;
  const lvlMatch = mySnap.details?.match(/L(\d+)/i);
  const resolveIt = mySnap.item ? gen.items.get(toID(mySnap.item))?.name : undefined;
  const resolveAb = mySnap.ability ? gen.abilities.get(toID(mySnap.ability))?.name : undefined;
  const p = new Pokemon(gen, mySpec.name, {
    level: lvlMatch ? Number(lvlMatch[1]) : 100,
    item: resolveIt,
    ability: resolveAb,
    teraType: mySnap.terastallized ? mySnap.teraType : undefined,
    status: mySnap.status || undefined,
    boosts: mySnap.boosts,
  });
  preserveExactPokemonStats(p, mySnap.maxHp, mySnap.curHp, mySnap.stats);
  const abId = toID(resolveAb);
  if ((abId === "protosynthesis" || abId === "quarkdrive") && (mySnap.boostedStat || toID(resolveIt) === "boosterenergy")) {
    p.abilityOn = true;
    p.boostedStat = mySnap.boostedStat;
  }
  p.timesAttacked = mySnap.timesAttacked ?? 0;
  return p;
}

function evalSetMatchesObservation(genNum, gen, set, obs, currentOpp) {
  try {
    if (!obs?.mySnapshot || !obs?.oppSnapshot || IGNORED_DAMAGE_MOVES.has(toID(obs.moveName))) return null;
    const oppSpec = resolveSpeedSpec(gen, obs.oppSnapshot.species);
    if (!oppSpec) return null;
    const myCalc = buildObsPlayerPokemon(gen, obs.mySnapshot);
    if (!myCalc) return null;

    const atkSnap = obs.attackerSide === "my" ? obs.mySnapshot : obs.oppSnapshot;
    const rageHits = Math.max(0, Math.min(6, atkSnap.timesAttacked ?? 0));
    const move = new Move(gen, obs.moveName, {
      isCrit: Boolean(obs.isCrit),
      ...(toID(obs.moveName) === "ragefist" && rageHits > 0 ? { overrides: { basePower: 50 + rageHits * 50 } } : {}),
    });
    if (move.category === "Status") return null;

    const mySide = buildObsCalcSide(obs.mySideCond);
    const oppSide = buildObsCalcSide(obs.oppSideCond);
    const attackerIsMe = obs.attackerSide === "my";
    const field = new Field({
      gameType: obs.field?.gameType ?? "Singles",
      weather: obs.field?.weather,
      terrain: obs.field?.terrain,
      attackerSide: attackerIsMe ? mySide : oppSide,
      defenderSide: attackerIsMe ? oppSide : mySide,
    });

    const oppSnap = obs.oppSnapshot;
    const itemChoices = oppSnap.itemRemoved
      ? [undefined]
      : oppSnap.item
        ? [oppSnap.item]
        : currentOpp.item && !currentOpp.itemRemoved
          ? [currentOpp.item]
          : (() => {
              const list = (set.items ?? []).filter((it) => !isItemDisproven(currentOpp, it));
              return list.length ? list.slice(0, 3) : [undefined];
            })();
    const abChoices = oppSnap.ability
      ? [oppSnap.ability]
      : currentOpp.ability
        ? [currentOpp.ability]
        : (() => {
            const list = (set.abilities ?? []).filter((ab) => !isAbilityDisproven(currentOpp, ab));
            return list.length ? list.slice(0, 3) : [undefined];
          })();

    let ranCalc = false;
    for (const rawItem of itemChoices) {
      for (const rawAb of abChoices) {
        const resItem = rawItem ? gen.items.get(toID(rawItem))?.name : undefined;
        const resAb = rawAb ? gen.abilities.get(toID(rawAb))?.name : undefined;
        const oppCalc = new Pokemon(gen, oppSpec.name, {
          level: oppSnap.level || set.level || 100,
          item: resItem,
          ability: resAb,
          teraType: oppSnap.terastallized ? oppSnap.teraType : undefined,
          nature: set.nature ?? "Hardy",
          evs: set.evs,
          ivs: set.ivs,
          boosts: oppSnap.boosts,
          status: oppSnap.status || undefined,
        });
        oppCalc.originalCurHP = Math.max(1, Math.round(((oppSnap.hpPercent ?? 100) / 100) * oppCalc.maxHP()));
        const oppAbId = toID(resAb);
        if ((oppAbId === "protosynthesis" || oppAbId === "quarkdrive") && (oppSnap.boostedStat || toID(resItem) === "boosterenergy")) {
          oppCalc.abilityOn = true;
          oppCalc.boostedStat = oppSnap.boostedStat;
          if (toID(resItem) === "boosterenergy") oppCalc.item = undefined;
        }
        oppCalc.timesAttacked = oppSnap.timesAttacked ?? 0;

        const attacker = attackerIsMe ? myCalc : oppCalc;
        const defender = attackerIsMe ? oppCalc : myCalc;
        const res = calculate(gen, attacker, defender, move, field);
        const rolls =
          typeof res.damage === "number"
            ? [res.damage]
            : Array.isArray(res.damage) && typeof res.damage[0] === "number"
              ? res.damage
              : [];
        if (!rolls.length) continue;
        ranCalc = true;

        let obsMin;
        let obsMax;
        if (obs.exactHp) {
          obsMin = obs.fainted ? obs.prevCurHp : obs.prevCurHp - obs.newCurHp;
          obsMax = obs.fainted ? Infinity : obsMin;
          if (obsMin <= 0) return null;
        } else {
          const maxHP = defender.maxHP() || 100;
          if (obs.fainted) {
            obsMin = Math.max(1, Math.floor((Math.max(1, obs.prevPct - 1.5) / 100) * maxHP));
            obsMax = Infinity;
          } else {
            const pctDrop = obs.prevPct - obs.newPct;
            obsMin = Math.max(0, Math.floor(((pctDrop - 1.5) / 100) * maxHP));
            obsMax = Math.ceil(((pctDrop + 1.5) / 100) * maxHP);
          }
        }
        if (rolls.some((r) => r >= obsMin && r <= obsMax)) return true;
      }
    }
    return ranCalc ? false : null;
  } catch {
    return null;
  }
}

function inferEvRanges(genNum, gen, scored, obsList, pokemon) {
  const ranges = Object.fromEntries(EV_STAT_ORDER.map((stat) => [stat, { min: 0, max: 252 }]));
  if (!obsList.length) return ranges;

  const signature = JSON.stringify({
    genNum,
    obsList,
    species: pokemon.species,
    item: pokemon.item,
    itemRemoved: pokemon.itemRemoved,
    ability: pokemon.ability,
    moves: pokemon.moves,
    disprovedItems: pokemon.disprovedItems,
    disprovedAbilities: pokemon.disprovedAbilities,
    sets: scored.map(({ set, dmgMisses }) => [set.id, set.name, set.level, set.nature, set.evs, set.ivs, set.items, set.abilities, dmgMisses]),
  });
  const cached = evRangeCache.get(pokemon);
  if (cached?.signature === signature) return cached.ranges;

  const affectedStats = new Set();
  for (const obs of obsList) {
    try {
      const category = new Move(gen, obs.moveName).category;
      if (category !== "Physical" && category !== "Special") continue;
      if (obs.attackerSide === "my") {
        affectedStats.add("hp");
        affectedStats.add(category === "Physical" ? "def" : "spd");
      } else {
        affectedStats.add(category === "Physical" ? "atk" : "spa");
      }
    } catch {
      continue;
    }
  }

  for (const stat of affectedStats) {
    const matchesByValue = [];
    for (let evValue = 0; evValue <= 252; evValue += 4) {
      let bestMisses = Infinity;
      for (const { set } of scored) {
        const adjustedSet = { ...set, evs: { ...set.evs, [stat]: evValue } };
        let misses = 0;
        let matchedObservation = false;
        for (const obs of obsList) {
          const matched = evalSetMatchesObservation(genNum, gen, adjustedSet, obs, pokemon);
          if (matched === false) misses += 1;
          if (matched === true) matchedObservation = true;
        }
        if (matchedObservation) bestMisses = Math.min(bestMisses, misses);
      }
      matchesByValue.push({ evValue, bestMisses });
    }

    const minimumMisses = Math.min(...matchesByValue.map((entry) => entry.bestMisses));
    const compatibleValues = matchesByValue
      .filter((entry) => entry.bestMisses === minimumMisses && Number.isFinite(entry.bestMisses))
      .map((entry) => entry.evValue);
    if (compatibleValues.length) {
      ranges[stat] = { min: compatibleValues[0], max: compatibleValues[compatibleValues.length - 1] };
    }
  }
  evRangeCache.set(pokemon, { signature, ranges });
  return ranges;
}

// ============================================================================
// SECTION 4: Scoring Candidate Sets & Usage-Based Probabilities
// ============================================================================

function aggregateFeature(sets, getOpts) {
  const weights = new Map();
  for (const entry of sets) {
    const opts = getOpts(entry.set).filter(Boolean);
    if (!opts.length) continue;
    const share = entry.probability / opts.length;
    for (const opt of opts) {
      const id = toID(opt);
      const prev = weights.get(id);
      if (prev) prev.prob += share;
      else weights.set(id, { label: opt, prob: share });
    }
  }
  const rows = Array.from(weights.values()).sort((a, b) => b.prob - a.prob);
  const total = rows.reduce((sum, x) => sum + x.prob, 0) || 1;
  return rows.map((x) => ({ value: x.label, probability: x.prob / total }));
}

function aggregateMoves(sets, observedMoves) {
  const weights = new Map();
  const seenObserved = new Set(observedMoves.map((m) => toID(m)));
  for (const m of observedMoves) weights.set(toID(m), { label: m, prob: 1 });

  const addProb = (move, delta) => {
    const id = toID(move);
    if (!id || seenObserved.has(id)) return;
    const prev = weights.get(id);
    if (prev) prev.prob = Math.min(1, prev.prob + delta);
    else weights.set(id, { label: move, prob: Math.min(1, delta) });
  };

  for (const entry of sets) {
    const slots = entry.set.moveSlots;
    const isRandbatPool = slots.length === 1 && slots[0].length > 4;
    if (isRandbatPool) {
      const scale = Math.min(1, 4 / slots[0].length);
      for (const m of slots[0]) addProb(m, entry.probability * scale);
    } else {
      for (const slot of slots) {
        if (!slot.length) continue;
        const share = entry.probability / slot.length;
        for (const m of slot) addProb(m, share);
      }
    }
  }

  return Array.from(weights.values())
    .sort((a, b) => b.prob - a.prob)
    .map((x) => ({ value: x.label, probability: x.prob }));
}

const spreadSignature = (evs, nature) =>
  `${EV_STAT_ORDER.map((k) => evs?.[k] ?? 0).join("/")}|${nature || "Hardy"}`;

function enrichCandidatesWithUsage(candidates, usageStats, pokemon) {
  if (!usageStats) return candidates;
  const isRandbat = candidates.some((c) => c.moveSlots?.length === 1 && c.moveSlots[0].length > 4);
  if (isRandbat) return candidates;

  const topItems = Array.from(usageStats.items.values()).sort((a, b) => b.frac - a.frac).slice(0, 5).map((x) => x.name);
  const topAbilities = Array.from(usageStats.abilities.values()).sort((a, b) => b.frac - a.frac).slice(0, 3).map((x) => x.name);
  const topTeras = Array.from(usageStats.teraTypes.values()).sort((a, b) => b.frac - a.frac).slice(0, 4).map((x) => x.name);
  const topMoves = Array.from(usageStats.moves.values()).sort((a, b) => b.frac - a.frac).filter((x) => x.frac >= 0.03).slice(0, 10).map((x) => x.name);

  const baseLevel = candidates[0]?.level ?? pokemon.level ?? 100;
  const hasOnlyGeneric = candidates.length === 1 && candidates[0].name === "Standard (Unlisted)";
  const spreadSigs = new Set();
  const out = [];

  if (!hasOnlyGeneric) {
    const spreadFracMap = new Map(usageStats.spreads.map((sp) => [spreadSignature(sp.evs, sp.nature), sp.frac]));
    for (const c of candidates) {
      spreadSigs.add(spreadSignature(c.evs, c.nature));
      const itemFrac = c.items.length ? Math.max(...c.items.map((it) => usageStats.items.get(toID(it))?.frac ?? 0.05)) : 0.25;
      const moveFracs = c.moveSlots.flat().map((m) => usageStats.moves.get(toID(m))?.frac ?? 0.1);
      const avgMoveFrac = moveFracs.length ? moveFracs.reduce((a, b) => a + b, 0) / moveFracs.length : 0.3;
      const spreadFrac = spreadFracMap.get(spreadSignature(c.evs, c.nature)) ?? 0.08;
      const ladderScore = 0.2 + 0.5 * itemFrac + 0.3 * avgMoveFrac + 0.4 * spreadFrac;
      out.push({ ...c, priorWeight: c.priorWeight * ladderScore });
    }
  }

  for (const sp of usageStats.spreads.slice(0, hasOnlyGeneric ? 6 : 4)) {
    const sig = spreadSignature(sp.evs, sp.nature);
    if (spreadSigs.has(sig)) continue;
    spreadSigs.add(sig);
    out.push({
      id: `${toID(pokemon.species)}::usage::${sig}`,
      name: `Ladder (${sp.nature})`,
      priorWeight: Math.max(0.01, sp.frac * (hasOnlyGeneric ? 1 : 0.75)),
      level: baseLevel,
      items: topItems.length ? topItems : (candidates[0]?.items ?? ["Leftovers"]),
      abilities: topAbilities.length ? topAbilities : (candidates[0]?.abilities ?? []),
      teraTypes: topTeras.length ? topTeras : (candidates[0]?.teraTypes ?? []),
      nature: sp.nature,
      evs: { ...sp.evs },
      ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
      moveSlots: topMoves.length ? [topMoves] : (candidates[0]?.moveSlots ?? []),
    });
  }

  const totalPrior = out.reduce((s, x) => s + x.priorWeight, 0) || 1;
  return out.map((x) => ({ ...x, priorWeight: x.priorWeight / totalPrior }));
}

function hasObservedClues(pokemon) {
  return Boolean(
    pokemon.moves?.length ||
      pokemon.item ||
      pokemon.itemRemoved ||
      pokemon.ability ||
      pokemon.teraType ||
      pokemon.disprovedItems?.length ||
      pokemon.disprovedAbilities?.length ||
      pokemon.speedObservations?.length ||
      pokemon.damageObservations?.length,
  );
}

function aggregateUsageMoves(sets, pokemon, usageStats) {
  const observedMoves = pokemon.moves ?? [];
  const weights = new Map();
  const seenObserved = new Set(observedMoves.map((m) => toID(m)));
  for (const m of observedMoves) weights.set(toID(m), { label: m, prob: 1 });

  if (observedMoves.length < 4) {
    const useSetAdj = hasObservedClues(pokemon);
    const setMoves = aggregateMoves(sets, []);
    const setMoveWeights = new Map(setMoves.map((m) => [toID(m.value), m.probability]));
    for (const [id, entry] of usageStats.moves.entries()) {
      if (seenObserved.has(id) || entry.frac < 0.01) continue;
      const setCompat = setMoveWeights.get(id);
      const adj = useSetAdj && setCompat !== undefined ? Math.min(1.15, Math.max(0.25, 0.75 + setCompat * 0.5)) : 1;
      weights.set(id, { label: entry.name, prob: Math.min(0.99, entry.frac * adj) });
    }
    for (const m of setMoves) {
      const id = toID(m.value);
      if (!seenObserved.has(id) && !weights.has(id) && m.probability >= 0.02) {
        weights.set(id, { label: m.value, prob: m.probability });
      }
    }
  }

  return Array.from(weights.values())
    .sort((a, b) => b.prob - a.prob)
    .map((x) => ({ value: x.label, probability: x.prob }));
}

function aggregateUsageFeature(sets, pokemon, usageMap, getSetOpts, allowFn = () => true) {
  const useSetAdj = hasObservedClues(pokemon);
  const setSupport = useSetAdj ? new Map(aggregateFeature(sets, getSetOpts).map((x) => [toID(x.value), x.probability])) : null;
  const rows = [];
  for (const [id, entry] of usageMap.entries()) {
    if (!allowFn(entry.name)) continue;
    const support = setSupport?.get(id);
    const w = entry.frac * (useSetAdj ? (support !== undefined ? Math.max(0.05, 0.35 + support) : 0.5) : 1);
    if (w > 0) rows.push({ value: entry.name, w });
  }
  if (!rows.length) return aggregateFeature(sets, (s) => getSetOpts(s).filter(allowFn));
  const total = rows.reduce((s, r) => s + r.w, 0) || 1;
  return rows.sort((a, b) => b.w - a.w).map((r) => ({ value: r.value, probability: r.w / total }));
}

function scoreCandidates(genNum, pokemon, rawCandidates, dexAbilities = [], opts = {}) {
  const gen = Generations.get(genNum);
  const usageStats = opts.usageStats ?? null;
  const candidates = enrichCandidatesWithUsage(rawCandidates, usageStats, pokemon);
  const obsList = (pokemon.damageObservations ?? []).slice(-6);
  const speSpec = resolveSpeedSpec(gen, pokemon.species);
  const speObsList = (pokemon.speedObservations ?? []).length
    ? pokemon.speedObservations.slice(-6)
    : pokemon.boosts.spe === 0 && pokemon.status !== "par"
      ? [
          ...(pokemon.speedGreaterThan ?? []).map((targetSpe) => ({ relation: "gt", targetSpe })),
          ...(pokemon.speedLessThan ?? []).map((targetSpe) => ({ relation: "lt", targetSpe })),
        ]
      : [];

  const evaluate = (setList) =>
    setList.map((set) => {
      let weight = Math.max(1e-6, set.priorWeight);

      for (const move of pokemon.moves) {
        const id = toID(move);
        const hasMove = set.moveSlots.some((slot) => slot.some((m) => toID(m) === id));
        weight *= hasMove ? 1.15 : 0.01;
      }

      if (pokemon.item) {
        const itemId = toID(pokemon.item);
        if (set.items.some((it) => toID(it) === itemId)) weight *= 1.25;
        else if (set.items.length) weight *= 0.015;
      }

      if (set.items.length && set.items.every((it) => isItemDisproven(pokemon, it))) {
        weight *= 0.005;
      }

      if (pokemon.ability && set.abilities.length) {
        const abId = toID(pokemon.ability);
        weight *= set.abilities.some((ab) => toID(ab) === abId) ? 1.2 : 0.01;
      } else if (set.abilities.length && set.abilities.every((ab) => isAbilityDisproven(pokemon, ab))) {
        weight *= 0.005;
      }

      if (pokemon.teraType && set.teraTypes.length) {
        const teraId = toID(pokemon.teraType);
        weight *= set.teraTypes.some((t) => toID(t) === teraId) ? 1.2 : 0.05;
      }

      let speMisses = 0;
      let needsScarf = false;
      if (speSpec && speObsList.length) {
        const speItems = pokemon.itemRemoved
          ? [undefined]
          : pokemon.item
            ? [pokemon.item]
            : (() => {
                const list = (set.items ?? []).filter((it) => !isItemDisproven(pokemon, it));
                return list.length ? list : [undefined];
              })();
        for (const sObs of speObsList) {
          const matchesItem = (it) => {
            const eff = calcObservedSetSpeed(gen, speSpec, set, sObs, it);
            return sObs.relation === "gt" ? eff >= sObs.targetSpe : eff <= sObs.targetSpe;
          };
          if (!speItems.some(matchesItem)) {
            speMisses += 1;
          } else if (
            sObs.relation === "gt" &&
            !pokemon.item &&
            !pokemon.itemRemoved &&
            speItems.some((it) => toID(it) === "choicescarf") &&
            speItems.some((it) => toID(it) !== "choicescarf" && !matchesItem(it))
          ) {
            needsScarf = true;
          }
        }
        if (speMisses > 0) weight *= 0.05 ** speMisses;
      }
      const effectiveSet = needsScarf ? { ...set, items: ["Choice Scarf"] } : set;

      let dmgMatches = 0;
      let dmgMisses = 0;
      for (const obs of obsList) {
        const matched = evalSetMatchesObservation(genNum, gen, effectiveSet, obs, pokemon);
        if (matched === true) dmgMatches += 1;
        else if (matched === false) dmgMisses += 1;
      }
      if (dmgMatches > 0) weight *= 1.35 ** dmgMatches;
      if (dmgMisses > 0) weight *= 0.02 ** dmgMisses;

      return { set: effectiveSet, weight, dmgMisses, speMisses };
    });

  let scored = evaluate(candidates);

  const isRandbat =
    /random/i.test(opts.formatId ?? "") ||
    candidates.some((c) => c.moveSlots?.length === 1 && c.moveSlots[0].length > 4);
  if (!isRandbat && (obsList.length > 0 || speObsList.length > 0) && candidates.length > 0) {
    const bestTotalMisses = Math.min(...scored.map((x) => x.dmgMisses + x.speMisses));
    if (bestTotalMisses > 0) {
      const base = scored.slice().sort((a, b) => b.weight - a.weight)[0].set;
      const prefBias = (speSpec?.baseStats?.atk ?? 0) >= (speSpec?.baseStats?.spa ?? 0) ? "phys" : "spec";
      const synTemplates = ARCHETYPE_SPREADS.map((ar) => ({
        ...base,
        name: `Inferred (${ar.label})`,
        nature: ar.nature,
        evs: { ...ar.evs },
        priorWeight: base.priorWeight * (ar.bias === prefBias ? 0.95 : 0.75),
      }));
      if (
        scored.some((x) => x.speMisses > 0) &&
        !pokemon.item &&
        !pokemon.itemRemoved &&
        !isItemDisproven(pokemon, "choicescarf")
      ) {
        synTemplates.push({
          ...base,
          name: "Inferred (Choice Scarf)",
          items: ["Choice Scarf"],
          nature: prefBias === "phys" ? "Jolly" : "Timid",
          evs:
            prefBias === "phys"
              ? { hp: 0, atk: 252, def: 0, spa: 0, spd: 4, spe: 252 }
              : { hp: 0, atk: 0, def: 0, spa: 252, spd: 4, spe: 252 },
          priorWeight: base.priorWeight * 0.95,
        });
      }
      const synScored = evaluate(synTemplates).filter((x) => x.dmgMisses + x.speMisses < bestTotalMisses);
      if (synScored.length) scored = scored.concat(synScored);
    }
  }

  const total = scored.reduce((sum, x) => sum + x.weight, 0) || 1;
  const sets = scored
    .map((x) => ({ set: x.set, probability: x.weight / total }))
    .sort((a, b) => b.probability - a.probability);
  const evRanges = opts.inferEvRanges === false ? undefined : inferEvRanges(genNum, gen, scored, obsList, pokemon);
  if (evRanges && obsList.length && scored.length && scored.every((x) => x.dmgMisses > 0)) {
    const baseSet = sets[0].set;
    const baseScored = scored.find((x) => x.set === baseSet) ?? scored[0];
    const backtrackedEvs = { ...baseSet.evs };
    let changed = false;
    for (const stat of EV_STAT_ORDER) {
      const r = evRanges[stat];
      if (r && (r.min > 0 || r.max < 252)) {
        const mid = Math.round(((r.min + r.max) / 2) / 4) * 4;
        if (backtrackedEvs[stat] !== mid) {
          backtrackedEvs[stat] = mid;
          changed = true;
        }
      }
    }
    if (changed) {
      const btSet = { ...baseSet, id: `${baseSet.id}-backtracked`, evs: backtrackedEvs };
      let btMisses = 0;
      for (const obs of obsList) {
        if (evalSetMatchesObservation(genNum, gen, btSet, obs, pokemon) === false) btMisses += 1;
      }
      if (btMisses < baseScored.dmgMisses) {
        sets.unshift({ set: btSet, probability: 1 });
        const norm = sets.reduce((sum, x) => sum + x.probability, 0) || 1;
        for (const x of sets) x.probability /= norm;
      }
    }
  }

  return {
    pokemon,
    sets,
    evRanges,
    hasUsageStats: Boolean(usageStats),
    moves: usageStats?.moves?.size ? aggregateUsageMoves(sets, pokemon, usageStats) : aggregateMoves(sets, pokemon.moves),
    items: pokemon.itemRemoved
      ? [{ value: "None", probability: 1 }]
      : pokemon.item
        ? [{ value: pokemon.item, probability: 1 }]
        : usageStats?.items?.size
          ? aggregateUsageFeature(sets, pokemon, usageStats.items, (s) => s.items, (it) => !isItemDisproven(pokemon, it))
          : aggregateFeature(sets, (s) => s.items.filter((it) => !isItemDisproven(pokemon, it))),
    abilities: (() => {
      if (pokemon.ability) return [{ value: pokemon.ability, probability: 1 }];
      const predicted = usageStats?.abilities?.size
        ? aggregateUsageFeature(sets, pokemon, usageStats.abilities, (s) => s.abilities, (ab) => !isAbilityDisproven(pokemon, ab))
        : aggregateFeature(sets, (s) => s.abilities.filter((ab) => !isAbilityDisproven(pokemon, ab)));
      if (predicted.length) return predicted;
      const dexPool = getFallbackSpeciesAbilities(genNum, pokemon.species, dexAbilities).filter(
        (ab) => !isAbilityDisproven(pokemon, ab),
      );
      if (!dexPool.length) return [];
      const share = 1 / dexPool.length;
      return dexPool.map((value) => ({ value, probability: share }));
    })(),
    teraTypes: pokemon.teraType
      ? [{ value: pokemon.teraType, probability: 1 }]
      : usageStats?.teraTypes?.size
        ? aggregateUsageFeature(sets, pokemon, usageStats.teraTypes, (s) => s.teraTypes)
        : aggregateFeature(sets, (s) => s.teraTypes),
  };
}

export function predictPokemonSets(genNum, pokemon, candidates, rawNotes = null, dexAbilities = [], opts = {}) {
  const { notes, cleared } = reconcileNotesWithClues(pokemon, rawNotes ?? {});
  const base = scoreCandidates(genNum, pokemon, candidates, dexAbilities, opts);
  if ((notes.evs || notes.nature) && base.evRanges && (pokemon.damageObservations ?? []).length) {
    const impossibleEv = notes.evs && EV_STAT_ORDER.some((stat) => {
      const r = base.evRanges[stat];
      const v = notes.evs[stat] ?? 0;
      return r && (r.min > 0 || r.max < 252) && (v < r.min || v > r.max);
    });
    if (impossibleEv) {
      delete notes.evs;
      delete notes.nature;
      cleared.push("EV spread disproven");
    }
  }
  const notedMon = applyNotesToPokemon(pokemon, notes);
  const active =
    notedMon === pokemon
      ? base
      : scoreCandidates(genNum, notedMon, candidates, dexAbilities, { ...opts, inferEvRanges: false });

  return {
    ...active,
    evRanges: base.evRanges,
    pokemon,
    baseItems: base.items,
    baseAbilities: base.abilities,
    baseTeraTypes: base.teraTypes,
    baseMoves: base.moves,
    notes,
    clearedNotes: cleared,
  };
}
