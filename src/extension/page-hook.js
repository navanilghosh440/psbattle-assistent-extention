(() => {
  if (window.__psBattleAssistantWsHooked) return;
  window.__psBattleAssistantWsHooked = true;

  const OrigWebSocket = window.WebSocket;
  if (!OrigWebSocket) return;

  let contentReady = false;
  const pendingFrames = [];

  window.addEventListener("message", (event) => {
    if (event.data?.source !== "ps-assistant-ready") return;
    if (event.source !== window && event.origin !== window.location.origin) return;
    if (contentReady) return;
    contentReady = true;
    while (pendingFrames.length) {
      window.postMessage({ source: "ps-assistant-ws", payload: pendingFrames.shift() }, "*");
    }
  });

  function emitPayload(payload) {
    if (contentReady) {
      window.postMessage({ source: "ps-assistant-ws", payload }, "*");
    } else {
      pendingFrames.push(payload);
      if (pendingFrames.length > 250) pendingFrames.shift();
    }
  }

  function HookedWebSocket(url, protocols) {
    const ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        emitPayload(event.data);
      }
    });
    return ws;
  }

  HookedWebSocket.prototype = OrigWebSocket.prototype;
  Object.setPrototypeOf(HookedWebSocket, OrigWebSocket);
  window.WebSocket = HookedWebSocket;
})();
