import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { Wallet, getBytes, toUtf8String } from "ethers";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import ts from "typescript";
import { buildSiweMessage, verifySiweMessage } from "../../../mcp-server/src/auth/siwe.js";
import * as core from "./siwe-core.js";
import * as wallets from "./wallet-provider.js";

const require = createRequire(import.meta.url);
function load(path, imports) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { fileName: path, compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022
  } });
  const exports = {};
  Function("exports", "require", outputText)(exports, name => imports[name] ?? require(name));
  return exports;
}

function extension(id, icon, name = id) {
  const key = Wallet.createRandom();
  const provider = Object.assign(new EventEmitter(), {
    calls: [],
    async request({ method, params }) {
      this.calls.push(method);
      if (method === "eth_requestAccounts") return [key.address];
      if (method === "personal_sign") {
        assert.equal(params[1], key.address);
        assert.match(params[0], /^0x[0-9a-f]+$/u);
        this.text = toUtf8String(params[0]);
        return key.signMessage(getBytes(params[0]));
      }
      if (method === "eth_sendTransaction") return "sent";
      assert.fail(method);
    }
  });
  return { info: { uuid: id, rdns: "test." + id, icon, name }, provider };
}

function discover(win, extensions) {
  win.addEventListener("eip6963:requestProvider", () => {
    for (const detail of extensions) {
      win.dispatchEvent(new win.CustomEvent("eip6963:announceProvider", { detail }));
    }
  });
  return wallets.createWalletProviderController({ currentWindow: () => win, storage: () => win.localStorage });
}

async function mount(t, extensions, fallback, selection) {
  const dom = new JSDOM("<main></main>", { url: "https://app.test" });
  const win = dom.window;
  win.ethereum = fallback;
  if (selection) win.localStorage.setItem(wallets.WALLET_PROVIDER_STORAGE_KEY, JSON.stringify(selection));
  const controller = discover(win, extensions);
  const originalFetch = globalThis.fetch;
  const logs = { messages: [], verified: [], saved: [], signedIn: [] };
  Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });
  globalThis.fetch = async (url, { body }) => {
    const { message, signature, wallet } = JSON.parse(body);
    if (url.endsWith("/auth/nonce")) {
      const text = buildSiweMessage({ address: wallet, domain: "app.test", uri: "https://app.test",
        statement: "Sign in — prêt", chainId: 1, nonce: "testnonce" + logs.messages.length, issuedAt: new Date().toISOString() });
      logs.messages.push(text);
      return Response.json({ message: text });
    }
    assert.ok(url.endsWith("/auth/verify"));
    logs.verified.push(message);
    const verified = verifySiweMessage(message, signature, { expectedDomain: "app.test", expectedChainId: 1 });
    return Response.json({ wallet: verified.recoveredAddress, token: "fixture", expiresAt: new Date().toISOString() });
  };
  const boundary = { ...wallets, connectWallet: controller.connect, cancelWalletPairing: controller.cancelPairing,
    walletRevision: controller.getRevision };
  const siwe = load("./siwe.ts", {
    "./token-store": { writeSession: value => logs.saved.push(value) },
    "@/lib/api/client": { setClientToken() {} }, "./wallet-provider.js": boundary, "./siwe-core.js": core
  });
  const { WalletSignInFlow } = load("../../components/auth/WalletSignInFlow.tsx", {
    "@/lib/auth/siwe": siwe, "@/lib/auth/wallet-provider.js": boundary,
    "@/lib/auth/use-wallet-provider": { useWalletConnection: () => React.useSyncExternalStore(controller.subscribe, controller.getSnapshot) },
    "@/components/ui/button": { Button: "button" }, "@/components/ui/badge": { Badge: "span" },
    "./WalletInstallGuidance": {}, "./WalletQrCode": {}
  });
  const root = createRoot(document.querySelector("main"));
  t.after(() => {
    act(() => root.unmount());
    win.close();
    globalThis.fetch = originalFetch;
    for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[name];
  });
  controller.inspect();
  const clock = new Map();
  win.setTimeout = (callback, ms) => { clock.set(callback, ms); return callback; };
  win.clearTimeout = callback => clock.delete(callback);
  await act(() => root.render(React.createElement(WalletSignInFlow, { onSignedIn: value => logs.signedIn.push(value) })));
  function button(title) {
    const button = [...document.querySelectorAll("button")].find(item => item.textContent.startsWith(title));
    assert.ok(button && !button.disabled, title + " must be enabled");
    return button;
  }
  return { controller, logs, button, click: title => act(async () => button(title).click()),
    expire: () => act(() => {
      assert.deepEqual([...clock.values()], [90000]);
      clock.keys().next().value();
    }) };
}

test("picker deduplicates, renders inert metadata and uses only the selected extension through verification and send", async t => {
  const a = extension("first", "https://example.test/icon", "<b>unsafe</b>" + "x".repeat(80));
  const b = extension("second", "data:image/svg+xml,<svg/>");
  const { click, controller, logs } = await mount(t, [a, b, { info: b.info, provider: a.provider }], a.provider);
  await click("Browser wallet");
  assert.equal(document.querySelectorAll("button").length, 3);
  assert.equal(document.querySelector("strong").textContent, a.info.name.slice(0, 64));
  assert.equal(document.querySelector("b"), null);
  assert.equal(document.querySelectorAll("img").length, 1);
  assert.equal(document.querySelector("img").getAttribute("src"), b.info.icon);
  assert.equal(document.querySelector("svg:not(.lucide)"), null);
  await click("second");
  await click("Sign this message");
  assert.equal(logs.signedIn.length, 1);
  assert.equal(logs.saved.length, 1);
  assert.deepEqual(logs.verified, logs.messages);
  assert.match(logs.messages[0], /prêt/);
  assert.equal(b.provider.text, logs.messages[0]);
  assert.equal(await controller.sendTransaction({}), "sent");
  assert.deepEqual(b.provider.calls, ["eth_requestAccounts", "personal_sign", "eth_sendTransaction"]);
  assert.deepEqual(a.provider.calls, []);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(wallets.WALLET_PROVIDER_STORAGE_KEY)),
    { version: 1, kind: "injected", rdns: b.info.rdns });
  assert.equal(b.provider.listenerCount("accountsChanged"), 1);
  await act(() => controller.connect("injected", a.info.uuid));
  assert.equal(b.provider.listenerCount("accountsChanged"), 0);
});

test("a new uuid restores by rdns even with a competing default", async () => {
  const dom = new JSDOM("", { url: "https://app.test" });
  const win = dom.window;
  const a = extension("first"), b = extension("second");
  win.ethereum = a.provider;
  win.localStorage.setItem(wallets.WALLET_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, kind: "injected", rdns: b.info.rdns }));
  b.info.uuid = "new";
  assert.equal((await discover(win, [a, b]).getActive()).provider, b.provider);
  dom.window.close();
});

for (const count of [0, 1]) {
  test(count + " announcements connect directly with a legacy selection", async t => {
    const a = extension("first"), b = extension("second");
    const { click } = await mount(t, count ? [b] : [], a.provider, { version: 1, kind: "injected" });
    await click("Browser wallet");
    assert.deepEqual((count ? b : a).provider.calls, ["eth_requestAccounts"]);
    assert.deepEqual((count ? a : b).provider.calls, []);
    assert.match(document.body.textContent, /Sign this message/);
  });

  test("missing remembered wallet requires explicit selection with " + count + " announcements", async t => {
    const a = extension("first");
    const { click, controller } = await mount(t, count ? [a] : [], a.provider, { version: 1, kind: "injected", rdns: "test.missing" });
    await act(async () => assert.rejects(controller.sendTransaction({}), /Choose a browser wallet/));
    await click("Browser wallet");
    assert.match(document.body.textContent, /saved wallet is unavailable/);
    assert.deepEqual(a.provider.calls, []);
    await click(count ? "first" : "Use browser wallet");
    assert.deepEqual(a.provider.calls, ["eth_requestAccounts"]);
  });
}

for (const stop of ["cancel", "timeout"]) {
  test(stop + " alone invalidates the signature without starting another attempt", async t => {
    const a = extension("first");
    const { click, expire, logs } = await mount(t, [a], a.provider);
    await click("Browser wallet");
    let release;
    const gate = new Promise(done => { release = done; });
    const original = a.provider.request.bind(a.provider);
    a.provider.request = args => gate.then(() => original(args));
    await click("Sign this message");
    if (stop === "cancel") await click("Cancel");
    else await expire();
    await act(async () => release());
    assert.equal(a.provider.text, logs.messages[0]);
    assert.deepEqual(logs.verified, []);
    assert.deepEqual(logs.saved, []);
    assert.deepEqual(logs.signedIn, []);
  });
}

for (const phase of ["account", "signature"]) {
  for (const stop of ["cancel", "timeout"]) {
    test(stop + " during " + phase + " ignores late answers even after a retry", async t => {
      const a = extension("first");
      const { click, button, expire, logs } = await mount(t, [a], a.provider);
      const original = a.provider.request.bind(a.provider);
      let resolve;
      const pending = new Promise(done => { resolve = done; });
      a.provider.request = args => args.method === (phase === "account" ? "eth_requestAccounts" : "personal_sign")
        ? pending : original(args);
      await click("Browser wallet");
      if (phase === "signature") await click("Sign this message");
      button("Cancel");
      if (stop === "timeout") {
        await expire();
        assert.equal(document.querySelector("[role=alert]").textContent,
          "No answer from your wallet. Open the extension and check for a pending request, unlock it, or pick another wallet.");
        button("Choose another wallet");
      } else await click("Cancel");
      a.provider.request = original;
      await click(stop === "timeout" ? "Try again" : "Browser wallet");
      await act(async () => resolve(phase === "account" ? await original({ method: "eth_requestAccounts" }) : "late"));
      assert.equal(logs.verified.length + logs.saved.length + logs.signedIn.length, 0);
      assert.equal(new Set(logs.messages).size, phase === "account" ? 1 : 2);
      await click("Sign this message");
      assert.deepEqual(logs.verified, [logs.messages.at(-1)]);
      assert.equal(logs.signedIn.length, 1);
    });
  }
}

test("timeout offers a different browser wallet while the first request is outstanding", async t => {
  const a = extension("first"), b = extension("second");
  const { click, expire, logs } = await mount(t, [a, b], a.provider);
  await click("Browser wallet");
  await click("first");
  let resolve;
  a.provider.request = () => new Promise(done => { resolve = done; });
  await click("Sign this message");
  await expire();
  await click("Choose another wallet");
  await click("second");
  await act(async () => resolve("late"));
  assert.deepEqual(logs.verified, []);
  await click("Sign this message");
  assert.deepEqual(logs.verified, [b.provider.text]);
  assert.equal(logs.saved.length, 1);
});

test("an account change while verification is in flight prevents writing or publishing the session", async t => {
  const a = extension("first");
  const { click, logs } = await mount(t, [a], a.provider);
  await click("Browser wallet");
  const verify = globalThis.fetch;
  let release;
  const gate = new Promise(done => { release = done; });
  globalThis.fetch = async (...args) => {
    const response = await verify(...args);
    await gate;
    return response;
  };
  await click("Sign this message");
  assert.equal(logs.verified.length, 1);
  await act(async () => {
    a.provider.emit("accountsChanged", []);
    release();
  });
  assert.deepEqual(logs.saved, []);
  assert.deepEqual(logs.signedIn, []);
});

test("switching providers invalidates a pending signature before verify", async t => {
  const a = extension("first"), b = extension("second");
  const { click, controller, logs } = await mount(t, [a, b], a.provider);
  await click("Browser wallet");
  await click("first");
  let resolve;
  a.provider.request = () => new Promise(done => { resolve = done; });
  await click("Sign this message");
  await act(() => controller.connect("injected", b.info.uuid));
  await act(async () => resolve("late"));
  assert.deepEqual(logs.verified, []);
  assert.deepEqual(logs.saved, []);
  assert.deepEqual(logs.signedIn, []);
});
