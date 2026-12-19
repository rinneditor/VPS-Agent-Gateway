import { setupOptions } from "./vpb-bootstrap";
import { keyLabel } from "./keypair";
import { mainOps, loginOps } from "../shared";
import { apiOps, validGeneration, validModel } from "../profiles";
import { BROWSER_KEYS, CLI_IDS } from "vps-agent-gateway/protocol";
import { check, validId } from "./store";
export function validate(login: boolean, op: unknown, raw: unknown) {
  const allowed: readonly string[] = login ? loginOps : mainOps;
  check(typeof op === "string" && allowed.includes(op), "DENIED");
  check(raw && typeof raw === "object" && !Array.isArray(raw));
  const a = raw as Record<string, unknown>;
  let keys: string[] = [];
  if (login) {
    if (op === "begin") {
      keys = ["mode"];
      check(a.mode === "remote-browser" || a.mode === "client-proxy");
    } else if (op === "input") {
      keys = ["type"];
      if (a.type === "click" || a.type === "wheel") {
        keys.push("x", "y");
        check(
          Number.isInteger(a.x) &&
            Number.isInteger(a.y) &&
            Number(a.x) >= 0 &&
            Number(a.x) < 800 &&
            Number(a.y) >= 0 &&
            Number(a.y) < 680,
        );
        if (a.type === "wheel") {
          keys.push("deltaX", "deltaY");
          check([a.deltaX, a.deltaY].every((v) => Number.isInteger(v) && Math.abs(Number(v)) <= 1000));
        }
      } else if (a.type === "text") {
        keys.push("text");
        check(
          typeof a.text === "string" && a.text.length && [...a.text].length <= 512 && !a.text.includes("\0"),
        );
      } else if (a.type === "key") {
        keys.push("key");
        check(BROWSER_KEYS.some((k) => k === a.key));
      } else check(a.type === "back" || a.type === "refresh");
    } else if (op === "ack") {
      keys = ["seq"];
      check(Number.isSafeInteger(a.seq));
    } else if (op === "code") keys = ["value"];
    else if (op === "tab") keys = ["tabId"];
  } else if (op === "generateKey" || op === "copyPublicKey" || op === "showPublicKey") {
    keys = ["name"];
    keyLabel(a.name);
  } else if (op !== "downloadDesktopUpdate" && op !== "cancelDesktopUpdate" && op !== "checkDesktopUpdate" && op !== "init" && op !== "quit" && op !== "pickIdentity") {
    if (op === "save")
      keys = [
        "id",
        "name",
        "sshAlias",
        "sshUser",
        "sshPort",
        "identityFile",
        "proxyMode",
        "vpbProtocol",
        "refreshVpb",
        "installVpb",
        "installPort",
        "installAddress",
        "sshProxyUrl",
        "sshProxyTarget",
        "clientProxyUrl",
        "rdpLocalPort",
      ];
    else {
      validId(a.id);
      keys = ["id"];
      if (op === "checkVpb" && a.refresh !== undefined) {
        keys.push("refresh");
        check(a.refresh === true);
      }
      if (op === "copyConnection") {
        keys.push("field");
        check(["host", "username", "port", "identityFile"].includes(String(a.field)) && typeof a.field === "string");
      }
      if (op === "deployNode") {
        const fields = ["gateway", "desktop", "account", "vpb"];
        keys.push(...fields);
        check(fields.every((k) => typeof a[k] === "boolean") && fields.some((k) => a[k] === true));
      }
      if (op === "viewport") {
        keys.push("x", "y", "width", "height");
        check(
          keys
            .slice(1)
            .every((k) => Number.isSafeInteger(a[k]) && Number(a[k]) >= 0 && Number(a[k]) <= 32768),
        );
      }
      if (op === "display") {
        keys.push("action");
        check(
          typeof a.action === "string" &&
            ["fit", "actual", "dynamic", "detach", "dock", "full", "restore", "hide"].includes(a.action),
        );
      }
      if (op === "cancel") {
        validId(a.runId);
        check(Number.isSafeInteger(a.startedAt));
        keys.push("runId", "startedAt");
      }
      if (apiOps.some(action => action === op)) {
        const cli = a.cli === undefined ? "codex" : a.cli;
        check(cli === "codex" || cli === "claude-code", "API_CONFIG");
        keys.push("cli");
        const bound = op === "apiUpdate" || op === "apiDelete" || (op !== "apiCreate" && a.profile !== undefined);
        if (op === "apiCreate" || bound) {
          keys.push("profile");
          validId(a.profile);
        }
        if (bound) {
          keys.push("instanceId", "revision");
          check(validGeneration(a.instanceId) && validGeneration(a.revision), "API_CONFIG");
        }
        if (op === "apiDelete") {
          keys.push("confirmation");
          check(a.confirmation === a.profile, "API_CONFIG");
        } else {
          keys.push("baseUrl", "model", "apiKey");
          check(typeof a.baseUrl === "string" && a.baseUrl.length <= 1024 &&
            (validModel(cli, a.model) || (op === "apiModels" && a.model === "")), "API_CONFIG");
          if (!bound || a.apiKey !== undefined) {
            check(typeof a.apiKey === "string" && (cli === "codex" ? /^[!-~]{1,4096}$/ : /^[!-~]{8,16384}$/).test(a.apiKey),
              "API_CONFIG");
          }
        }
      }
      if (op === "installAgent") {
        check(CLI_IDS.some(c => c === a.cli));
        keys.push("cli");
      }
      if (op === "create") {
        validId(a.profile);
        check(CLI_IDS.some((c) => c === a.cli));
        keys.push("profile", "cli");
      }
      if (["login", "remote", "proxy", "auth", "delete", "logout", "clear"].includes(op)) {
        keys.push("key");
        check(typeof a.key === "string" && /^[\w-]{1,64}:[\w-]{1,64}$/.test(a.key));
        if (op === "delete") {
          keys.push("confirmation");
          check(a.confirmation === a.key.split(":")[0]);
        }
      }
    }
  }
  if (op === "save") setupOptions(a);
  if (op === "save" && a.refreshVpb !== undefined)
    check(a.refreshVpb === true && (a.proxyMode === "vpb" || a.proxyMode === "vpb-desktop"));
  check(Object.keys(a).every((k) => keys.includes(k)));
  return a;
}
