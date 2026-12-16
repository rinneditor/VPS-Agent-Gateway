import { createConnection } from "node:net";
import { connectProxy } from "./ssh-proxy";

async function relay() {
  const [, , host, port] = process.argv;
  const portOverride = Number(process.env.VAG_VPB_PORT);
  const socket =
    process.env.VAG_VPB_PORT !== undefined
      ? createConnection({ host: "127.0.0.1", port: portOverride })
      : await connectProxy(process.env.VAG_SSH_PROXY, process.env.VAG_SSH_TARGET || host, Number(port));
  socket.once("error", () => socket.destroy());
  process.stdin.once("error", () => socket.destroy());
  process.stdout.once("error", () => socket.destroy());
  socket.once("close", () => process.stdin.pause());
  process.stdin.pipe(socket).pipe(process.stdout);
}
relay().catch(() => {
  process.exitCode = 1;
});
