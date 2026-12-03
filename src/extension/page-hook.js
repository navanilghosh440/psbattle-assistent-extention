(() => {
  if (window.__psBattleAssistantWsHooked) return;
  window.__psBattleAssistantWsHooked = true;

  const OrigWebSocket = window.WebSocket;
  if (!OrigWebSocket) return;

  function HookedWebSocket(url, protocols) {
    const ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        window.postMessage({ source: "ps-assistant-ws", payload: event.data }, "*");
      }
    });
    return ws;
  }

  HookedWebSocket.prototype = OrigWebSocket.prototype;
  Object.setPrototypeOf(HookedWebSocket, OrigWebSocket);
  window.WebSocket = HookedWebSocket;
})();
