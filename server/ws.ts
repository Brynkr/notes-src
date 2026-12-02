// A minimal WebSocket server (RFC 6455), enough for the terminal: text frames
// both ways, ping/pong, close. Node has a WebSocket client but no server, and
// the server takes no npm dependencies.

import { createHash } from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** Largest message accepted from the browser (pasting a big block of text). */
const MAX_MESSAGE = 4 * 1024 * 1024;

export interface WebSocketConn {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage: (text: string) => void;
  onClose: () => void;
  readonly closed: boolean;
}

/** Finish the HTTP upgrade handshake; null (and a 400 answer) if it isn't a valid WebSocket request. */
export function acceptWebSocket(req: http.IncomingMessage, socket: Duplex, head: Buffer): WebSocketConn | null {
  const key = req.headers["sec-websocket-key"];
  if (req.headers.upgrade?.toLowerCase() !== "websocket" || typeof key !== "string" || req.headers["sec-websocket-version"] !== "13") {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return null;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return wrap(socket, head);
}

function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode; // FIN + opcode; server frames are never masked
  if (len < 126) head[1] = len;
  else if (len < 65536) {
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

function wrap(socket: Duplex, head: Buffer): WebSocketConn {
  let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let parts: Buffer[] = [];
  let partsLen = 0;
  let closed = false;
  const decoder = new StringDecoder("utf8");

  const conn: WebSocketConn = {
    onMessage: () => undefined,
    onClose: () => undefined,
    get closed() {
      return closed;
    },
    send(text) {
      if (!closed) socket.write(frame(0x1, Buffer.from(text, "utf8")));
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      const body = Buffer.alloc(2 + Buffer.byteLength(reason));
      body.writeUInt16BE(code, 0);
      body.write(reason, 2);
      socket.write(frame(0x8, body));
      finish();
      socket.end();
    },
  };

  function finish(): void {
    if (closed) return;
    closed = true;
    conn.onClose();
  }

  function fail(code: number): void {
    conn.close(code);
    socket.destroy();
  }

  socket.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return fail(1009);
        len = Number(big);
        off = 10;
      }
      if (!masked) return fail(1002); // browsers always mask
      if (len > MAX_MESSAGE) return fail(1009);
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);

      if (opcode === 0x8) {
        // Close: answer it and stop.
        if (!closed) socket.write(frame(0x8, payload.subarray(0, 2)));
        finish();
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(frame(0xa, payload)); // ping -> pong
        continue;
      }
      if (opcode === 0xa) continue; // pong
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        parts.push(payload);
        partsLen += payload.length;
        if (partsLen > MAX_MESSAGE) return fail(1009);
        if (!fin) continue;
        const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        parts = [];
        partsLen = 0;
        conn.onMessage(decoder.write(whole) + decoder.end());
        continue;
      }
      return fail(1002);
    }
  });
  socket.on("close", finish);
  socket.on("error", finish);
  return conn;
}
