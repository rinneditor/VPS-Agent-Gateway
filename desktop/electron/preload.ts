import { contextBridge, ipcRenderer } from "electron";
import { mainOps, loginOps, type Bridge, type Notice } from "../shared";
const allowed: readonly string[] = location.hash === "#login" ? loginOps : mainOps;
const api: Bridge = {
  call(action, args = {}) {
    if (!allowed.includes(action)) return Promise.resolve({ ok: false, error: "DENIED" });
    return ipcRenderer.invoke("vag:command", action, args);
  },
  listen(fn) {
    const listener = (_: unknown, event: Notice) => fn(event);
    ipcRenderer.on("vag:event", listener);
    return () => ipcRenderer.removeListener("vag:event", listener);
  },
};
contextBridge.exposeInMainWorld("vag", api);
