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

1. Install **Violentmonkey** (recommended) or **Tampermonkey** from your browser's extension store.
   *(In Chrome, open `chrome://extensions`, click **Details** on Violentmonkey/Tampermonkey, and turn on **Allow user scripts**.)*
2. Click to install from the latest GitHub release:
   - [Install PS Battle Assistant Userscript](https://github.com/navanilghosh440/psbattle-assistent-extention/releases/latest/download/ps-battle-assistant.user.js)
3. Open a battle on `play.pokemonshowdown.com` (or `*.psim.us`). Updates are pulled automatically from [Releases](https://github.com/navanilghosh440/psbattle-assistent-extention/releases/latest).

You can also download prebuilt `ps-battle-assistant-chrome.zip` and `ps-battle-assistant-firefox.zip` packages from the [Latest Release](https://github.com/navanilghosh440/psbattle-assistent-extention/releases/latest) page if you prefer loading the extension unpacked.

> **Tips:** Custom set server URLs and cache clearing are available in the extension popup (for unpacked installs) or in the Violentmonkey/Tampermonkey menu (**Set Custom Sets URL** / **Clear Cached Sets**). If you install or reload the extension while a battle tab is already open, refresh that tab once so it attaches cleanly.

## Local Development & Offline Simulator

Requires Node.js (and Python 3 if you want to run the offline mock Showdown server).

```bash
npm install
npm test          # Run unit and integration tests
npm run build     # Build dist/chrome/, dist/firefox/, and deploy/ps-battle-assistant.user.js
npm run check     # Run tests + build together
npm run sim       # Start the offline mock Showdown server on http://127.0.0.1:8787
```

### Loading Unpacked Locally

1. Run `npm run check`.
2. **Chrome / Edge / Brave:** Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** on `dist/chrome/`.
3. **Firefox:** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and pick `dist/firefox/manifest.json`.
4. To test offline without connecting to Showdown, run `npm run sim`, open `http://127.0.0.1:8787`, and step through the built-in OU or Random Battle fixtures.

## Project Layout

- **`logic/`** — JavaScript engine & battle flow (`Step 1` → `Step 5`):
  1. `logic/page-hook.js`: Listens to Showdown's WebSocket messages and reads format-legal moves/abilities.
  2. `logic/protocol-parser.js`: Reads battle messages into live team, field, damage-roll, and speed state.
  3. `logic/sets.js`: Loads Smogon/Randbats/usage stats and predicts opponent sets, EV spreads, and moves.
  4. `logic/damage-calc.js`: Runs `@smogon/calc` for damage ranges, KO odds, and Speed.
  5. `logic/app.js`: Connects everything to the Showdown overlay UI and handles your clicks/overrides.
- **`design/`** — Visual layout & popup UI:
  - `design/overlay.css`: Panel colors, Showdown dark theme, grids, and popovers.
  - `design/popup.html` & `design/popup.js`: Toolbar popup for Custom Sets URL and cache clearing.
- **`deploy/`** — Packaging & browser deployment:
  - `deploy/build.mjs`: Bundles `logic/` + `design/` into Chrome, Firefox, and Violentmonkey/userscript targets (`dist/`).
  - `deploy/background.js`: Extension background worker that fetches and caches set/usage files.
  - `deploy/userscript-shim.js`: Violentmonkey/Tampermonkey bridge (built into `dist/userscript/ps-battle-assistant.user.js`).
- **`sim/`** — Offline Python mock Showdown server and replay fixtures.
- **`tests/`** — Automated tests mirroring `logic/` (`protocol-parser`, `sets`, `damage-calc`, `integration`).

## Flow of Control

```mermaid
flowchart LR
  WS["1. Showdown WebSocket<br/>(logic/page-hook.js)"] --> Parse["2. Update Battle State<br/>(logic/protocol-parser.js)"]
  Parse --> Sets["3. Predict Sets & EVs<br/>(logic/sets.js)"]
  Sets --> Calc["4. Calculate Damage & Speed<br/>(logic/damage-calc.js)"]
  Calc --> UI["5. Render Overlay & Overrides<br/>(logic/app.js + design/)"]
```
