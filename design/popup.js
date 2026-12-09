/**
 * Extension toolbar popup: saves custom Set API URL and clears cached format JSONs.
 */

const extApi = globalThis.__psAssistantApi ?? globalThis.browser ?? globalThis.chrome;

const SETTINGS_KEY = "ps_assistant_settings";
const input = document.getElementById("baseUrl");
const saveBtn = document.getElementById("saveBtn");
const clearCacheBtn = document.getElementById("clearCacheBtn");
const statusEl = document.getElementById("status");

extApi.storage.local.get(SETTINGS_KEY).then((res) => {
  const settings = res[SETTINGS_KEY] ?? {};
  if (settings.customSetsBaseUrl) input.value = settings.customSetsBaseUrl;
});

saveBtn.addEventListener("click", async () => {
  const customSetsBaseUrl = input.value.trim();
  await extApi.storage.local.set({ [SETTINGS_KEY]: { customSetsBaseUrl } });
  statusEl.textContent = customSetsBaseUrl ? "Saved custom Set API URL." : "Reset to Auto mode.";
});

clearCacheBtn.addEventListener("click", async () => {
  const res = await extApi.runtime.sendMessage({ type: "CLEAR_CACHE" });
  statusEl.textContent = `Cleared ${res?.cleared ?? 0} cached format(s).`;
});
