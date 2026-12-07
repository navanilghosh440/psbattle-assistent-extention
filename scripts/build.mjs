import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const pkg = JSON.parse(await readFile(path.join(rootDir, "package.json"), "utf8"));
const REPO_URL = "https://github.com/navanilghosh440/psbattle-assistent-extention";
const RELEASE_USERSCRIPT_URL = `${REPO_URL}/releases/latest/download/ps-battle-assistant.user.js`;

const MATCHES = [
  "*://play.pokemonshowdown.com/*",
  "*://*.psim.us/*",
  "http://localhost/*",
  "http://127.0.0.1/*",
];

function createManifest(target) {
  const base = {
    manifest_version: 3,
    name: "PS Battle Assistant",
    version: pkg.version,
    description: "Predicts opponent Pokémon Showdown sets dynamically and displays live damage calculations.",
    permissions: ["storage"],
    host_permissions: ["https://data.pkmn.cc/*", "http://localhost/*", "http://127.0.0.1/*"],
    background:
      target === "firefox"
        ? { scripts: ["background.js"], type: "module" }
        : { service_worker: "background.js", type: "module" },
    action: { default_popup: "popup.html", default_title: "PS Battle Assistant" },
    content_scripts:
      target === "chrome"
        ? [
            { matches: MATCHES, js: ["page-hook.js"], run_at: "document_start", world: "MAIN" },
            { matches: MATCHES, js: ["content.js"], css: ["overlay.css"], run_at: "document_start" },
          ]
        : [{ matches: MATCHES, js: ["content.js"], css: ["overlay.css"], run_at: "document_start" }],
    web_accessible_resources: [{ resources: ["page-hook.js"], matches: MATCHES }],
  };
  if (target === "firefox") {
    base.browser_specific_settings = {
      gecko: { id: "ps-battle-assistant@local.dev", strict_min_version: "109.0" },
    };
  }
  return `${JSON.stringify(base, null, 2)}\n`;
}

async function buildTarget(target) {
  const outDir = path.join(distDir, target);
  await mkdir(outDir, { recursive: true });

  await esbuild.build({
    entryPoints: {
      background: path.join(rootDir, "src/extension/background.js"),
      content: path.join(rootDir, "src/extension/content.js"),
      "page-hook": path.join(rootDir, "src/extension/page-hook.js"),
      popup: path.join(rootDir, "src/extension/popup.js"),
    },
    outdir: outDir,
    bundle: true,
    minify: true,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
  });

  await writeFile(path.join(outDir, "manifest.json"), createManifest(target));
  await copyFile(path.join(rootDir, "src/extension/overlay.css"), path.join(outDir, "overlay.css"));
  await copyFile(path.join(rootDir, "src/extension/popup.html"), path.join(outDir, "popup.html"));
}

async function buildUserscript() {
  const outDir = path.join(distDir, "userscript");
  await mkdir(outDir, { recursive: true });
  const outfile = path.join(outDir, "ps-battle-assistant.user.js");
  const userscriptVersion = process.env.USERSCRIPT_VERSION?.trim() || pkg.version;
  const pageHookBuild = await esbuild.build({
    entryPoints: [path.join(rootDir, "src/extension/page-hook.js")],
    bundle: true,
    minify: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
  });
  const pageHookCode = pageHookBuild.outputFiles[0].text;
  const shimBuild = await esbuild.build({
    entryPoints: [path.join(rootDir, "src/extension/userscript-shim.js")],
    bundle: true,
    minify: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    loader: { ".css": "text" },
    define: { __PS_BA_PAGE_HOOK__: JSON.stringify(pageHookCode) },
  });
  const contentBuild = await esbuild.build({
    entryPoints: [path.join(rootDir, "src/extension/content.js")],
    bundle: true,
    minify: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
  });
  const banner = [
    "// ==UserScript==",
    "// @name         PS Battle Assistant",
    `// @namespace    ${REPO_URL}`,
    `// @version      ${userscriptVersion}`,
    "// @description  Predicts opponent Pokémon Showdown sets dynamically and calculates live damage matchups.",
    "// @author       navanilghosh440",
    "// @match        *://play.pokemonshowdown.com/*",
    "// @match        *://*.psim.us/*",
    "// @match        http://localhost/*",
    "// @match        http://127.0.0.1/*",
    "// @grant        GM_xmlhttpRequest",
    "// @grant        GM_getValue",
    "// @grant        GM_setValue",
    "// @grant        GM_deleteValue",
    "// @grant        GM_listValues",
    "// @grant        GM_addStyle",
    "// @grant        GM_registerMenuCommand",
    "// @grant        unsafeWindow",
    "// @connect      data.pkmn.cc",
    "// @connect      localhost",
    "// @connect      127.0.0.1",
    "// @connect      *",
    "// @run-at       document-start",
    `// @homepageURL  ${REPO_URL}`,
    `// @supportURL   ${REPO_URL}/issues`,
    `// @downloadURL  ${RELEASE_USERSCRIPT_URL}`,
    `// @updateURL    ${RELEASE_USERSCRIPT_URL}`,
    "// ==/UserScript==",
  ].join("\n");

  const userscriptSource = [
    banner,
    "(() => {",
    "  globalThis.__psBaBoot = function () {",
    contentBuild.outputFiles[0].text.trim(),
    "  };",
    shimBuild.outputFiles[0].text.trim(),
    "})();",
    "",
  ].join("\n");

  await writeFile(outfile, userscriptSource, "utf8");
  await copyFile(outfile, path.join(rootDir, "ps-battle-assistant.user.js"));
}

await Promise.all(["chrome", "firefox"].map(buildTarget).concat(buildUserscript()));
console.log("Built extension bundles -> dist/chrome, dist/firefox, and ps-battle-assistant.user.js");
