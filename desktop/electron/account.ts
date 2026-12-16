import { check } from "./store";
export type Action = "create" | "read" | "verify";
export function parseReply(action: Action, out: string) {
  if (action === "verify" && (out === "SESSION" || out === "WAIT")) return out;
  if (action === "read" && out === "MISSING") return out;
  check(action !== "verify" && /^VAG1 [a-zA-Z0-9_-]{40}$/.test(out), "RDP_ACCOUNT");
  return out.slice(5);
}
