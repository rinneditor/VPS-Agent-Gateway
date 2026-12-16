import assert from "node:assert/strict";
import { test } from "node:test";
import { VagClient, validateLocalProxyUrl } from "../src/sdk/client.js";

test("local proxy URLs normalize loopback hostnames and retain explicit ports", () => {
  for (const [input, expected] of [
    ["http://127.0.0.1:7897", "http://127.0.0.1:7897"],
    ["http://localhost:80/", "http://127.0.0.1:80"],
    ["HTTP://LOCALHOST:00080", "http://127.0.0.1:80"],
    ["socks5://localhost:1/", "socks5://127.0.0.1:1"],
    ["socks5h://127.0.0.1:65535", "socks5h://127.0.0.1:65535"],
  ] as const) {
    assert.equal(validateLocalProxyUrl(input), expected);
  }
});

test("local proxy URLs reject ambiguous authorities, invalid ports and URL extras", () => {
  for (const input of [
    "", "127.0.0.1:7897", "http://localhost", "socks5://localhost:", "http://localhost:0", "http://localhost:65536",
    "http://localhost:+80", "http://localhost:8e1", "http://localhost:7.5", "http://127.0.0.2:7897",
    "http://proxy.example.test:80", "http://example.test/localhost:80", "http://localhost.example.test:80",
    "http://localhost.:80", "http://[::1]:80", "http://0x7f000001:80", "http://127.1:80", "http://%6cocalhost:80",
    "http://@localhost:80", "http://user:password@localhost:80", "http://localhost:80@proxy.example.test",
    "http://localhost:80/path", "http://localhost:80//", "http://localhost:80/foo/..", "http://localhost:80\\",
    "http://localhost:80/?", "socks5://localhost:7897?key=example", "socks5://localhost:7897#", "http://localhost:80/#x",
    "https://localhost:7897", "socks4://localhost:7897", "file://localhost:7897", " http://localhost:80",
    "http://localhost:80\n", "http://local\thost:80", "http://localhost:80\u0000",
  ]) {
    assert.throws(() => validateLocalProxyUrl(input), { name: "TypeError" }, input);
  }
});

test("client profile and run lifecycle calls use the matching routes and preserve legacy browser stop", async () => {
  const seen: { method: string | undefined; path: string; body: unknown }[] = [];
  const client = new VagClient({ baseUrl: "http://127.0.0.1:8000", token: "fixture",
    fetch: async (url, init) => {
      seen.push({ method: init?.method, path: new URL(String(url)).pathname,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      return Response.json({});
    } });
  await client.listProfiles();
  await client.logout("slot");
  await client.logout("slot", { clearBrowserCache: false });
  await client.listRuns();
  await client.stopBrowser();
  await client.stopBrowser(undefined, "slot");
  await client.stopBrowser(undefined, { profileId: "slot", clearCache: true });
  assert.deepEqual(seen, [
    { method: "GET", path: "/v1/profiles", body: undefined },
    { method: "POST", path: "/v1/profiles/slot/logout", body: undefined },
    { method: "POST", path: "/v1/profiles/slot/logout", body: { clearBrowserCache: false } },
    { method: "GET", path: "/v1/runs", body: undefined },
    { method: "POST", path: "/v1/browser/stop", body: undefined },
    { method: "POST", path: "/v1/browser/stop", body: { profileId: "slot" } },
    { method: "POST", path: "/v1/browser/stop", body: { profileId: "slot", clearCache: true } },
  ]);
});
