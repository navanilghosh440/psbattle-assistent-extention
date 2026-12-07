# PS Battle Assistant

An in-tab browser extension and userscript that automates damage calculations and opponent set prediction while you play Pokémon Showdown, reading the live battle state so calcs update on their own as the match unfolds.

## Features

Core capabilities integrated directly into your Pokémon Showdown battle tab:

- **Built-In Live Calculations:** Computes two-way damage rolls, KO odds, and likely Speed directly inside the match—no switching back and forth to external damage calculators.
- **Adaptive Inference:** Processes battle events as the game unfolds, using revealed moves, turn order, and observed damage to narrow down possible opponent sets, spreads, items, and abilities.
- **Manual Overrides:** Lets you override any opponent item, ability, Tera type, EV spread, form, stat stage, or potential move whenever you want to test specific reads or edge cases.
- **Clean Overlay:** Docks neatly over the battle log during games and minimizes with `–` whenever you want to read or use chat.

## Install (Chrome, Edge, Firefox)

The easiest way to run it without keeping any files on your computer is the userscript build:

1. Install **Tampermonkey** or **Violentmonkey** from your browser's extension store.
   *(In Chrome, open `chrome://extensions`, click **Details** on Tampermonkey/Violentmonkey, and turn on **Allow user scripts**.)*
2. Click to install from the latest GitHub release:
   - [Install PS Battle Assistant Userscript](https://github.com/navanilghosh440/psbattle-assistent-extention/releases/latest/download/ps-battle-assistant.user.js)
3. Open a battle on `play.pokemonshowdown.com` (or `*.psim.us`). Updates are pulled automatically from [Releases](https://github.com/navanilghosh440/psbattle-assistent-extention/releases/latest).

You can also download prebuilt `ps-battle-assistant-chrome.zip` and `ps-battle-assistant-firefox.zip` packages from the [Latest Release](https://github.com/navanilghosh440/psbattle-assistent-extention/releases/latest) page if you prefer loading the extension unpacked.

> **Tips:** Custom set server URLs and cache clearing are available in the extension popup (for unpacked installs) or in the Tampermonkey/Violentmonkey menu (**Set Custom Sets URL** / **Clear Cached Sets**). If you install or reload the extension while a battle tab is already open, refresh that tab once so it attaches cleanly.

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

- `src/core/protocol-parser.js`: Parses Showdown WebSocket protocol lines into battle state.
- `src/core/set-provider.js`: Fetches and caches format sets and usage stats.
- `src/core/set-predictor.js`: Scores candidate sets, usage odds, damage rolls, speed clues, and user notes.
- `src/core/damage-calc.js`: Wraps `@smogon/calc` for damage ranges, KO odds, forms, sprite URLs, and effective Speed.
- `src/extension/`: Extension UI (`content.js`, `overlay.css`), WebSocket hook (`page-hook.js`), background worker (`background.js`), popup, and userscript bridge (`userscript-shim.js`).
- `scripts/build.mjs`: Bundles everything with `esbuild` (`iife` format) into Chrome, Firefox, and userscript outputs.
- `sim/`: Zero-dependency Python mock Showdown server and offline battle/set fixtures.
- `tests/`: Automated unit and end-to-end tests (`node --test`).
