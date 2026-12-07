# PS Battle Assistant

A browser extension and userscript for Pokémon Showdown that watches live battles, narrows down opponent sets as clues appear, and shows two-way `@smogon/calc` damage and KO chances right inside the battle tab.

## What It Does

- **Team Bar, Sprites & Status:** Shows both teams' remaining HP, fainted status, and subtle status badges (`BRN`, `PAR`, `PSN`, `TOX`, `SLP`, `FRZ`), using Pokémon sprites for the opponent (falling back to names if a sprite fails to load). Click any Pokémon on either row to inspect or preview switch-in matchups—including automatic **Intimidate** (`Defiant` / `Competitive`) switch-in drops when selecting a benched Intimidate Pokémon.
- **Live Set Prediction & Full Abilities:** Pulls Smogon and Random Battle sets from `data.pkmn.cc` for the active format, maps cosmetic formes (`Maushold-Four`, `Dudunsparce-Three-Segment`, etc.) cleanly, and falls back to Showdown's Dex to list all possible abilities with updated probabilities as moves, items, abilities, hazards, and Tera types are revealed.
- **Interactive Notes:** Click any opponent item, ability, Tera type, form, or move slot to pin or override your own read without losing the underlying odds.
- **Auto Stat Stages & Two-Way Damage Calcs:** Shows the opponent's most likely Speed and computes two-way damage/KO odds (including **Rage Fist** hit scaling and **Rolls** inspection). Two compact `You` / `Opp` rows auto-detect `-6` to `+6` stages for `Atk`, `Def`, `SpA`, and `SpD` alongside `Tera` toggles; pick any dropdown value to test custom stages manually, click a stat label (`Atk`, `Def`, etc.) to revert that stat, or click **Auto** to reset all overrides.
- **Unobtrusive Docking:** Shows a subtle Poké Ball active badge in the bottom-right corner outside battles, docks cleanly over the battle log during a match (while keeping Showdown tooltips on top), and collapses with `–` whenever you want to read or type in chat.

## Install (Chrome, Edge, Firefox)

The easiest way to run it without keeping any files on your computer is the userscript build:

1. Install **Tampermonkey** or **Violentmonkey** from your browser's extension store.
   *(In Chrome, open `chrome://extensions`, click **Details** on Tampermonkey/Violentmonkey, and turn on **Allow user scripts**.)*
2. Click to install from the latest GitHub release:
   - [Install PS Battle Assistant Userscript](https://github.com/navanilghosh440/psbattle-assistent-extention/releases/latest/download/ps-battle-assistant.user.js)
3. Open a battle on `play.pokemonshowdown.com` (or `*.psim.us`). Updates are pulled automatically from [Releases](https://github.com/navanilghosh440/psbattle-assistent-extention/releases/latest).

You can also download prebuilt `ps-battle-assistant-chrome.zip` and `ps-battle-assistant-firefox.zip` packages from the [Latest Release](https://github.com/navanilghosh440/psbattle-assistent-extention/releases/latest) page if you prefer loading the extension unpacked.

> **Tips:** Custom set server URLs and cache clearing are available in the extension popup (for unpacked installs) or in the Tampermonkey/Violentmonkey menu (**Set Custom Sets URL** / **Clear Cached Sets**). If you install or reload the extension while a battle tab is already open, refresh that tab once so the WebSocket hook attaches cleanly.

## Local Development & Offline Simulator

Requires Node.js (and Python 3 if you want to run the offline mock Showdown server).

```bash
npm install
npm test          # Run unit and integration tests
npm run build     # Build dist/chrome/, dist/firefox/, and ps-battle-assistant.user.js
npm run check     # Run tests + build together
npm run sim       # Start the offline mock Showdown server on http://127.0.0.1:8787
```

### Loading Unpacked Locally

1. Run `npm run check`.
2. **Chrome / Edge / Brave:** Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** on `dist/chrome/`.
3. **Firefox:** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and pick `dist/firefox/manifest.json`.
4. To test offline without connecting to Showdown, run `npm run sim`, open `http://127.0.0.1:8787`, and step through the built-in OU or Random Battle fixtures.

## Project Layout

- `src/core/protocol-parser.js`: Parses Showdown WebSocket protocol lines into battle state (teams, HP, moves, items, abilities, hazards, weather/terrain, boosts, speed clues).
- `src/core/set-provider.js`: Fetches and caches sets for the active format (up to 3 formats cached).
- `src/core/set-predictor.js`: Scores candidate sets against revealed battle clues and user-pinned notes.
- `src/core/damage-calc.js`: Wraps `@smogon/calc` for damage ranges, KO odds, forms, sprite URLs, and effective Speed.
- `src/extension/`: Browser extension UI (`content.js`, `overlay.css`), WebSocket hook (`page-hook.js`), background fetch/cache worker (`background.js`), popup, and Tampermonkey/Violentmonkey bridge (`userscript-shim.js`).
- `scripts/build.mjs`: Bundles everything with `esbuild` (`iife` format) into Chrome, Firefox, and userscript outputs.
- `sim/`: Zero-dependency Python mock Showdown server and offline battle/set fixtures.
- `tests/`: Automated unit and end-to-end tests (`node --test`).

### Development Notes

- Keep `esbuild` output in `iife` format so `content.js` and `page-hook.js` work cleanly in both Chrome and Firefox.
- Keep `buildPlayerPokemon()` in `src/core/damage-calc.js` reading your exact stats from `|request|` JSON whenever available.
- Only pass `teraType` to `@smogon/calc` when a Pokémon has actually Terastallized (or the user toggles the Tera preview button).
- Keep `npm test` and `npm run sim` completely offline.
