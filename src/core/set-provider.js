import { Generations, toID } from "@smogon/calc";

const asArray = (val) => (val == null ? [] : Array.isArray(val) ? val : [val]);
const cleanSpeciesName = (species) => species.replace(/-\*$/, "").trim() || "Bulbasaur";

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

const EV_STAT_ORDER = ["hp", "atk", "def", "spa", "spd", "spe"];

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
  // Fallback for "HP: 252 / Atk: 252 / ... / Nature: Adamant" style keys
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
    const spreadsObj = raw.spreads ?? {};
    for (const [k, v] of Object.entries(spreadsObj)) {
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

const FUNCTIONAL_FORME_SUFFIX_RE =
  /^(Alola|Galar|Hisui|Paldea|Mega|Mega-[XYZ]|Primal|Gmax|Origin|Therian|Wash|Heat|Mow|Frost|Fan|Rapid-Strike|Single-Strike|Wellspring|Hearthflame|Cornerstone|Attack|Defense|Speed|Sky|Black|White|Resolute|Dusk|Dawn|Dawn-Wings|Dusk-Mane|Ultra|Midnight|Low-Key|School|Blade|Shield|Ash|Complete|10%|10|Shadow|Ice|Crowned|Busted|Noice|Hangry|Hero|Stellar|Terastal|Roaring|Unbound|F|Female|M|Male)$/i;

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
