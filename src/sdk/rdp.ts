import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { connect } from "node:tls";
import type { TLSSocket } from "node:tls";
const RDP_REQUEST = Buffer.from("030000130ee000000000000100080001000000", "hex");
import { RDP_PORT } from "./protocol.js";
const RDP_HOST = "127.0.0.1";
const PROBE_TIMEOUT_MS = 1500;

interface FingerprintOptions { port?: number; timeoutMs?: number; signal?: AbortSignal }

export async function probeRdpTlsFingerprint(options: FingerprintOptions = {}): Promise<string> {
  const limit = AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit;
  signal.throwIfAborted();
  const socket = createConnection({ host: RDP_HOST, port: options.port ?? RDP_PORT });
  let secure: TLSSocket | undefined;
  const response = Buffer.alloc(19);
  let received = 0;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      const closed = () => reject(new Error("RDP closed the connection before TLS was ready."));
      signal.addEventListener("abort", onAbort, { once: true });
      socket.on("error", reject);
      socket.once("close", closed);
      socket.once("connect", () => socket.write(RDP_REQUEST));
      socket.on("data", function negotiate(chunk: Buffer) {
        if (chunk.length > response.length - received) {
          reject(new Error("Invalid RDP negotiation response length."));
          return;
        }
        chunk.copy(response, received);
        received += chunk.length;
        if (received >= 4 && response.readUInt32BE(0) !== 0x03000013) {
          reject(new Error("RDP did not return a TLS negotiation packet."));
          return;
        }
        if (received < response.length) return;
        if (response[4] !== 0x0e || response[5] !== 0xd0 ||
            response[11] !== 0x02 || response.readUInt16LE(13) !== 8 || response.readUInt32LE(15) !== 1) {
          reject(new Error("RDP did not negotiate TLS."));
          return;
        }
        socket.off("data", negotiate);
        // The certificate is measured here. The client must compare the digest over authenticated SSH.
        secure = connect({ socket, rejectUnauthorized: false });
        secure.on("error", reject);
        secure.once("close", closed);
        secure.once("secureConnect", () => {
          const der = secure?.getPeerCertificate(false).raw;
          if (!der?.length) reject(new Error("RDP did not provide a certificate."));
          else resolve(createHash("sha256").update(der).digest("hex"));
        });
      });
    });
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    secure?.destroy();
    socket.destroy();
  }
}
