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

export function buildFallbackSets(species, level, observedMoves = []) {
  const lockedItems = inferLockedFormeItems(species);
  return [
    {
      id: `${toID(cleanSpeciesName(species))}::Generic`,
      name: "Standard (Unlisted)",
      priorWeight: 1,
      level,
      items: lockedItems ?? ["Leftovers", "Heavy-Duty Boots", "Choice Scarf"],
      abilities: [],
      teraTypes: [],
      nature: "Hardy",
      evs: { hp: 84, atk: 84, def: 84, spa: 84, spd: 84, spe: 84 },
      ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
      moveSlots: observedMoves.map((m) => [m]),
    },
  ];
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
    const urls = formatId.includes("random")
      ? [`${this.baseUrl}/randbats/${formatId}.json`, `${this.baseUrl}/sets/${formatId}.json`]
      : [`${this.baseUrl}/sets/${formatId}.json`, `${this.baseUrl}/randbats/${formatId}.json`];

    for (const url of urls) {
      try {
        const res = await this.fetcher(url);
        if (!res.ok) continue;
        const json = await res.json();
        const parsed = url.includes("/randbats/")
          ? parseRandbatsJson(formatId, json)
          : parseSmogonSetsJson(formatId, json);
        if (parsed.bySpecies.size > 0) {
          this.seedFormat(parsed);
          return parsed;
        }
      } catch {
        // Offline or unsupported format: try next endpoint or fall back cleanly
      }
    }
    return null;
  }

  getSetsForSpecies(formatId, species, level, observedMoves = [], fallbackSpecies = null) {
    const index = this.cache.get(toID(formatId));
    if (!index) return buildFallbackSets(species, level, observedMoves);

    const direct = index.bySpecies.get(toID(cleanSpeciesName(species)));
    if (direct?.length) return direct;

    // Only match by prefix for Team Preview wildcard formes like "Urshifu-*"
    if (species.endsWith("-*")) {
      const prefix = toID(species.slice(0, -2));
      for (const [key, sets] of index.bySpecies.entries()) {
        if (key.startsWith(prefix)) return sets;
      }
    }

    if (fallbackSpecies && toID(cleanSpeciesName(fallbackSpecies)) !== toID(cleanSpeciesName(species))) {
      const fallbackDirect = index.bySpecies.get(toID(cleanSpeciesName(fallbackSpecies)));
      if (fallbackDirect?.length) return fallbackDirect;
    }

    return buildFallbackSets(species, level, observedMoves);
  }
}
