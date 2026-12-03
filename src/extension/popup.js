import { extApi } from "./browser-api.js";

const SETTINGS_KEY = "ps_assistant_settings";
const input = document.getElementById("baseUrl");
const saveBtn = document.getElementById("saveBtn");
const clearCacheBtn = document.getElementById("clearCacheBtn");
const statusEl = document.getElementById("status");

extApi.storage.local.get(SETTINGS_KEY).then((res) => {
  const custom = res[SETTINGS_KEY]?.customSetsBaseUrl;
  if (custom) input.value = custom;
});

saveBtn.addEventListener("click", async () => {
  const value = input.value.trim();
  await extApi.storage.local.set({ [SETTINGS_KEY]: { customSetsBaseUrl: value } });
  statusEl.textContent = value ? "Saved custom Set API URL." : "Reset to Auto mode.";
});

clearCacheBtn.addEventListener("click", async () => {
  const res = await extApi.runtime.sendMessage({ type: "CLEAR_CACHE" });
  statusEl.textContent = `Cleared ${res?.cleared ?? 0} cached format(s).`;
});
