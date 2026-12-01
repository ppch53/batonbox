import test from "node:test";
import assert from "node:assert/strict";
import { createClient as createBrowserClient } from "../public/client.js";
import { createClient as createSdkClient } from "../sdk/client.js";

for (const [name, createClient] of [["browser", createBrowserClient], ["SDK", createSdkClient]]) {
  test(`${name} Linux.do login preserves the return target and canonical origin`, t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    const navigations = [];
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: { assign: url => navigations.push(url) } },
    });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, "window", original);
      else delete globalThis.window;
    });

    // Existing callers can still navigate without options, relative to the current host.
    createClient().linuxdoLogin();
    assert.equal(navigations.pop(), "/api/auth/linuxdo");
    createClient("https://files.example.test/").linuxdoLogin();
    assert.equal(navigations.pop(), "https://files.example.test/api/auth/linuxdo");

    // An integration opened on an alias must use the configured canonical host and
    // return to the same Agent consent request, including its nested query string.
    const client = createClient("https://alias.example.test");
    const next = "/agent/authorize?client_id=qa&scope=files%3Aread";
    client.linuxdoLogin({ next }, "https://files.example.test");
    const consent = new URL(navigations.pop());
    assert.equal(consent.origin, "https://files.example.test");
    assert.equal(consent.pathname, "/api/auth/linuxdo");
    assert.equal(consent.searchParams.get("next"), next);

    // Without an override, the client's base is retained and the active view and
    // Unicode folder survive the round trip through URL encoding.
    const folder = '周报/研发 "A" + B';
    client.linuxdoLogin({ view: "collaboration", folder });
    const collaboration = new URL(navigations.pop());
    assert.equal(collaboration.origin, "https://alias.example.test");
    assert.equal(collaboration.pathname, "/api/auth/linuxdo");
    assert.equal(collaboration.searchParams.get("view"), "collaboration");
    assert.equal(collaboration.searchParams.get("folder"), folder);
  });
}
