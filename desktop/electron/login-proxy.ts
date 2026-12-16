import { isIPv4 } from "node:net";
import type { LoginStreamEvent, LoginCallbackRequest } from "vps-agent-gateway/protocol";
import { openNativeBrowser, prepareLoopbackCallback, hostedCallback } from "./browser";
import { check, Fault } from "./store";
import { forward, remote, type Forward, type Gateway } from "./tunnel";
type AuthUrl = Extract<LoginStreamEvent, { type: "auth_url" }>;

export class LocalLogin {
  private socks?: Forward;
  private chrome?: Awaited<ReturnType<typeof openNativeBrowser>>;
  private listener?: () => Promise<unknown>;
  private submit?: (s: string) => Promise<void>;
  private submitted = false;
  constructor(
    private g: Gateway,
    private dir: string,
    private cancel: AbortController,
  ) {}
  async start(signal: AbortSignal) {
    const node = this.g.node;
    let url = node.clientProxyUrl;
    if (!url) {
      const socks = (this.socks = await forward(node, "socks", signal));
      socks.signal.addEventListener("abort", () => this.cancel.abort(), { once: true });
      url = "socks5://127.0.0.1:" + socks.port;
    }
    const chrome = (this.chrome = await openNativeBrowser(this.dir, url, signal).catch(() => {
      throw new Fault("CHROME");
    }));
    void chrome.exited.then(() => {
      if (!this.submit && !this.submitted) this.cancel.abort();
    });
    const [actual, expected] = await Promise.all([
      chrome.readIpv4(signal).catch(() => ""),
      remote(node, "ipv4", signal),
    ]);
    check(isIPv4(expected) && actual === expected, "EGRESS");
  }
  async navigate(e: AuthUrl, profile: string, signal: AbortSignal) {
    const auth = new URL(e.url);
    check(auth.protocol === "https:" && !auth.username && !auth.password, "CALLBACK");
    const send = async (input: LoginCallbackRequest) => {
      check(!this.submitted, "CALLBACK");
      this.submitted = true;
      await this.g.client.submitLoginCallback(profile, input, signal);
    };
    if (e.callback.kind === "loopback") {
      this.listener = await prepareLoopbackCallback(e, send).catch(() => {
        throw new Fault("CALLBACK");
      });
    } else {
      this.submit = async (raw) => {
        let payload;
        try {
          payload = hostedCallback(raw, auth, e.callback);
        } catch {
          throw new Fault("CALLBACK");
        }
        await send(payload);
      };
    }
    await this.chrome!.navigate(e.url, signal);
  }
  async code(raw: string) {
    check(this.submit, "CALLBACK");
    await this.submit(raw);
  }
  async close() {
    await Promise.allSettled([this.listener?.(), this.chrome?.close(), this.socks?.close()]);
  }
}
