/** Cross-browser WebExtension API shim (Chrome, Edge, Brave, Firefox). */
export const extApi = globalThis.browser ?? globalThis.chrome;
