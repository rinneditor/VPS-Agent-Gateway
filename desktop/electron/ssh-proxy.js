import { once } from "node:events";
import { request } from "node:http";
import { createConnection, isIP } from "node:net";
import { validateLocalProxyUrl } from "vps-agent-gateway/client";

export function validateProxyTarget(raw) {
  if (typeof raw === "string" && raw === raw.trim() && raw.length <= 253) {
    if (isIP(raw) === 4) return raw;
    if (
      !/^[0-9.]+$/.test(raw) &&
      raw.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    )
      return raw;
  }
  throw new TypeError("Use a DNS name or an IPv4 address for the SSH proxy target.");
}

export function quotePath(value) {
  const path = process.platform === "win32" ? value.replaceAll("\\", "/") : value;
  if (/[\p{Cc}"'\\%$`&|;<>!]/u.test(path)) throw new TypeError("Unsupported path for the SSH proxy helper.");
  return '"' + path + '"';
}

function connectHttp(proxyPort, target, port) {
  const authority = target + ":" + port;
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port: proxyPort,
      agent: false,
      method: "CONNECT",
      path: authority,
      headers: { Host: authority },
      maxHeaderSize: 16384,
    });
    const timeout = setTimeout(() => req.destroy(new Error("HTTP CONNECT timeout")), 14000);
    req.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    req.once("connect", (res, socket, head) => {
      clearTimeout(timeout);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error("The HTTP proxy rejected the CONNECT request."));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}

function readBytes(socket, size) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      socket.off("readable", read);
      socket.off("end", ended);
      socket.off("close", ended);
      socket.off("error", failed);
    }
    function failed(error) {
      cleanup();
      reject(error);
    }
    function ended() {
      failed(new Error("The SOCKS5 proxy closed during negotiation."));
    }
    function read() {
      const bytes = socket.read(size);
      if (bytes?.length === size) {
        cleanup();
        resolve(bytes);
      } else if (bytes || socket.destroyed || socket.readableEnded) ended();
    }
    socket.on("readable", read);
    socket.once("end", ended);
    socket.once("close", ended);
    socket.once("error", failed);
    read();
  });
}

function encodeAddress(target) {
  if (isIP(target) === 4) return Buffer.from([1, ...target.split(".").map(Number)]);
  return Buffer.concat([Buffer.from([3, target.length]), Buffer.from(target, "ascii")]);
}

async function connectSocks(proxyPort, target, port) {
  const socket = createConnection({ host: "127.0.0.1", port: proxyPort });
  socket.on("error", () => {});
  const timeout = setTimeout(() => socket.destroy(new Error("SOCKS5 handshake timeout")), 14000);
  try {
    await once(socket, "connect");
    socket.write(Buffer.from([5, 1, 0]));
    const greeting = await readBytes(socket, 2);
    if (greeting[0] !== 5 || greeting[1] !== 0)
      throw new Error("The SOCKS5 proxy requires unsupported authorization.");
    const address = encodeAddress(target);
    const destinationPort = Buffer.alloc(2);
    destinationPort.writeUInt16BE(port);
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, destinationPort]));
    const response = await readBytes(socket, 4);
    if (response[0] !== 5 || response[1] !== 0 || response[2] !== 0)
      throw new Error("The SOCKS5 proxy rejected SSH.");
    const length = response[3] === 3 ? (await readBytes(socket, 1))[0] : { 1: 4, 4: 16 }[response[3]];
    if (!length) throw new Error("The SOCKS5 proxy returned an invalid address.");
    await readBytes(socket, length + 2);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function connectProxy(proxy, target, port) {
  const normalized = validateLocalProxyUrl(proxy);
  const host = validateProxyTarget(target);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("Invalid SSH port.");
  // A URL parser would strip an explicit HTTP port 80.
  const proxyPort = Number(normalized.slice(normalized.lastIndexOf(":") + 1));
  const socket = await (normalized.startsWith("http:") ? connectHttp : connectSocks)(proxyPort, host, port);
  socket.setNoDelay(true);
  return socket;
}
