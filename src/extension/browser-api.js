/** Cross-browser WebExtension / Userscript API shim (Chrome, Edge, Brave, Firefox). */
export const extApi = globalThis.__psAssistantApi ?? globalThis.browser ?? globalThis.chrome;
