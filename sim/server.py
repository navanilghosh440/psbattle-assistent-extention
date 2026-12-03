import base64
import hashlib
import json
import os
import struct
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

SIM_DIR = Path(__file__).resolve().parent
PORT = int(os.environ.get("PORT", "8787"))
WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def encode_ws_frame(text: str, opcode: int = 0x1) -> bytes:
    payload = text.encode("utf-8")
    n = len(payload)
    if n < 126:
        header = struct.pack("!BB", 0x80 | opcode, n)
    elif n < 65536:
        header = struct.pack("!BBH", 0x80 | opcode, 126, n)
    else:
        header = struct.pack("!BBQ", 0x80 | opcode, 127, n)
    return header + payload


def decode_ws_frames(buf: bytearray) -> list[tuple[int, bytes]]:
    frames = []
    offset = 0
    while offset + 2 <= len(buf):
        opcode = buf[offset] & 0x0F
        masked = (buf[offset + 1] & 0x80) != 0
        length = buf[offset + 1] & 0x7F
        header_len = 2

        if length == 126:
            if offset + 4 > len(buf):
                break
            (length,) = struct.unpack("!H", buf[offset + 2 : offset + 4])
            header_len = 4
        elif length == 127:
            if offset + 10 > len(buf):
                break
            (length,) = struct.unpack("!Q", buf[offset + 2 : offset + 10])
            header_len = 10

        total = header_len + (4 if masked else 0) + length
        if offset + total > len(buf):
            break

        pos = offset + header_len
        if masked:
            mask = buf[pos : pos + 4]
            pos += 4
            raw = buf[pos : pos + length]
            payload = bytes(raw[i] ^ mask[i % 4] for i in range(length))
        else:
            payload = bytes(buf[pos : pos + length])

        frames.append((opcode, payload))
        offset += total

    del buf[:offset]
    return frames


class SimHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        return  # Keep terminal clean unless debugging

    def send_bytes(self, status: int, content_type: str, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.headers.get("Upgrade", "").lower() == "websocket":
            self.handle_websocket()
            return

        try:
            path = urlparse(self.path).path
            if path in ("/", "/index.html"):
                html = (SIM_DIR / "index.html").read_bytes()
                self.send_bytes(200, "text/html; charset=utf-8", html)
                return

            if path.startswith("/api/sets/") or path.startswith("/api/randbats/"):
                sets_data = json.loads((SIM_DIR / "fixtures/sets-offline.json").read_text("utf-8"))
                bucket = sets_data["randbats"] if path.startswith("/api/randbats/") else sets_data["sets"]
                fmt = Path(path).stem
                payload = bucket.get(fmt)
                if payload is None:
                    self.send_bytes(404, "application/json", json.dumps({"error": "No offline fixture for format"}).encode())
                    return
                self.send_bytes(200, "application/json", json.dumps(payload).encode())
                return

            if path.startswith("/api/battles/"):
                name = Path(path).stem
                if name not in ("battle-ou", "battle-randbats"):
                    self.send_bytes(404, "application/json", json.dumps({"error": "Unknown battle fixture"}).encode())
                    return
                data = (SIM_DIR / f"fixtures/{name}.json").read_bytes()
                self.send_bytes(200, "application/json", data)
                return

            self.send_bytes(404, "text/plain; charset=utf-8", b"Not Found")
        except Exception as exc:
            self.send_bytes(500, "text/plain; charset=utf-8", f"Simulator error: {exc}".encode())

    def handle_websocket(self) -> None:
        key = self.headers.get("Sec-WebSocket-Key")
        if not key:
            self.send_bytes(400, "text/plain", b"Missing Sec-WebSocket-Key")
            return

        accept = base64.b64encode(hashlib.sha1(f"{key}{WS_MAGIC}".encode()).digest()).decode()
        self.wfile.write(
            (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            ).encode()
        )
        self.wfile.flush()
        self.close_connection = True

        buf = bytearray()
        while True:
            chunk = self.connection.recv(4096)
            if not chunk:
                break
            buf.extend(chunk)
            for opcode, payload in decode_ws_frames(buf):
                if opcode == 0x8:
                    return
                if opcode == 0x9:
                    self.connection.sendall(encode_ws_frame(payload.decode("utf-8", "ignore"), opcode=0xA))
                elif opcode == 0x1:
                    text = payload.decode("utf-8")
                    try:
                        parsed = json.loads(text)
                        if isinstance(parsed, dict) and isinstance(parsed.get("chunk"), str):
                            text = parsed["chunk"]
                    except json.JSONDecodeError:
                        pass
                    self.connection.sendall(encode_ws_frame(text))


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), SimHandler)
    print(f"Offline PS Battle Simulator running at http://127.0.0.1:{PORT}")
    server.serve_forever()
