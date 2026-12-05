# PS Battle Assistant

Plain-JavaScript cross-browser WebExtension (Chrome, Edge, Brave, Firefox) for Pokémon Showdown that watches battles over WebSocket, predicts opponent sets as clues are revealed, and computes live damage matchups via `@smogon/calc`.

## One-Click Install (Chrome / Edge / Firefox — Free, No Local Files)

1. Install **Tampermonkey** or **Violentmonkey** from your browser's extension store (in Chrome, enable **Allow User Scripts** or **Developer mode** in `chrome://extensions` if prompted by your userscript manager).
2. Click to install directly from GitHub:
   - [Install PS Battle Assistant Userscript](https://raw.githubusercontent.com/navanilghosh440/ps-battle-extention/main/ps-battle-assistant.user.js) (or download prebuilt `.zip` / `.user.js` assets from [Latest Release](https://github.com/navanilghosh440/ps-battle-extention/releases/latest))
3. Play on `play.pokemonshowdown.com` (`*.psim.us`) — the script runs directly from your browser storage and auto-updates from GitHub, so you don't need to keep this repository on your machine.

*(Optional settings **Set Custom Sets URL** and **Clear Cached Sets** are available in the Tampermonkey / Violentmonkey extension menu.)*

## Commands (Offline Ready)

```bash
npm test          # Run unit + end-to-end tests (node --test tests/*.test.js)
npm run build     # Bundle src/ into dist/chrome/, dist/firefox/, and ps-battle-assistant.user.js
npm run check     # Run npm test + npm run build (run after every edit)
npm run sim       # Start Python offline mock Showdown server at http://127.0.0.1:8787
```

## Architecture & File Map

Pipeline: `Showdown WebSocket` → `page-hook.js` → `content.js` → `protocol-parser.js` → `set-provider.js` (`background.js` proxy) → `set-predictor.js` → `damage-calc.js` → `#ps-battle-assistant` overlay.

- `src/core/protocol-parser.js` — `parseFormatInfo`, `createInitialBattleState`, `applyProtocolLine`, `applyProtocolChunk`. Buffers `|poke|` per side until `|request|` reveals `mySide`, and tracks moves, items, abilities, tera, boosts, hazards, weather/terrain, and speed clues.
- `src/core/set-provider.js` — `FormatSetProvider`. Loads **only the active format** (`sets/<format>.json` or `randbats/<format>.json`), LRU-caches up to 3 formats, and falls back gracefully if offline/unlisted.
- `src/core/set-predictor.js` — `predictPokemonSets`. Bayesian posterior over candidate sets (moves, items, Choice disproof on 2+ moves, Boots disproof on hazard dmg, abilities, tera, speed benchmarks).
- `src/core/damage-calc.js` — `calculateMatchups`. Wraps `@smogon/calc` for Player→Opp and Opp→Player % damage & KO chances.
- `src/extension/browser-api.js` — `extApi` shim (`__psAssistantApi ?? browser ?? chrome`).
- `src/extension/userscript-shim.js` & `userscript-entry.js` — `GM_*` storage/fetch/CSS/WebSocket bridge for `ps-battle-assistant.user.js`.
- `src/extension/page-hook.js` — Injected at `document_start`; wraps `window.WebSocket` to forward protocol frames via `window.postMessage`.
- `src/extension/background.js` — MV3 `FETCH_URL` proxy + `storage.local` cache (max 3 formats; skips `localhost`).
- `src/extension/content.js` & `overlay.css` — Room manager + floating HUD. Uses `${location.origin}/api` on `localhost`/`127.0.0.1`, else `https://data.pkmn.cc`.
- `src/extension/popup.html` & `popup.js` — Optional Set API base URL override + cache clear.
- `scripts/build.mjs` — `esbuild` (`format: "iife"`) + emits Chrome/Firefox MV3 manifests into `dist/chrome/` and `dist/firefox/`, plus `ps-battle-assistant.user.js`.
- `sim/server.py`, `sim/index.html`, `sim/fixtures/` — Zero-dep Python stdlib offline HTTP + WebSocket mock Showdown server with OU & Random Battle fixtures.
- `tests/*.test.js` — Unit & end-to-end integration tests (`node --test`).

## Key Invariants (For OpenCode / Contributors)

1. Keep `format: "iife"` in `scripts/build.mjs` so content scripts and page hooks work identically in Chrome and Firefox.
2. `buildPlayerPokemon()` in `src/core/damage-calc.js` overwrites `rawStats` and `stats` from `|request|` JSON—keep this intact.
3. Only pass `teraType` to `@smogon/calc` `new Pokemon()` when `terastallized === true`.
4. Only cache the active `formatId` (max 3 formats in `FormatSetProvider` and `background.js`).
5. `npm test` and `npm run sim` must stay 100% network-free.

## Load & Test Offline

1. Run `npm run check` (and re-run + click **Reload** in the browser extensions page whenever you edit `src/`).
2. **Chrome / Edge / Brave**: `chrome://extensions` → Developer mode → **Load unpacked** → `dist/chrome`.
3. **Firefox**: `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → `dist/firefox/manifest.json`.
4. In another terminal run `npm run sim`, open `http://127.0.0.1:8787`, and click **Next Turn Step** to test set predictions and damage calcs with no internet.
