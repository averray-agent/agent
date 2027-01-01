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
  let key = Wallet.createRandom();
  while (key.address === key.address.toLowerCase()) key = Wallet.createRandom();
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

function discover(win, extensions, options) {
  win.addEventListener("eip6963:requestProvider", () => {
    for (const detail of extensions) {
      win.dispatchEvent(new win.CustomEvent("eip6963:announceProvider", { detail }));
    }
  });
  return wallets.createWalletProviderController({ currentWindow: () => win, storage: () => win.localStorage, ...options });
}

async function mount(t, extensions, fallback, selection, options) {
  const dom = new JSDOM("<main></main>", { url: "https://app.test" });
  const win = dom.window;
  win.ethereum = fallback;
  if (selection) win.localStorage.setItem(wallets.WALLET_PROVIDER_STORAGE_KEY, JSON.stringify(selection));
  const clock = new Map();
  const schedule = (callback, ms) => { clock.set(callback, ms); return callback; };
  const cancelSchedule = callback => clock.delete(callback);
  let now = Date.now();
  const controller = discover(win, extensions, { ...options, now: () => now, schedule, cancelSchedule });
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
    "@/components/ui/button": { Button: ({ asChild, ...props }) => asChild ? props.children : React.createElement("button", props) }, "@/components/ui/badge": { Badge: "span" },
    "./WalletInstallGuidance": {}, "./WalletQrCode": { WalletQrCode: () => null }
  });
  const root = createRoot(document.querySelector("main"));
  t.after(async () => {
    await act(async () => root.unmount());
    win.close();
    globalThis.fetch = originalFetch;
    for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[name];
  });
  controller.inspect();
  win.setTimeout = schedule;
  win.clearTimeout = cancelSchedule;
  await act(() => root.render(React.createElement(WalletSignInFlow, { onSignedIn: value => logs.signedIn.push(value) })));
  function button(title) {
    const button = [...document.querySelectorAll("button")].find(item => item.textContent.startsWith(title));
    assert.ok(button && !button.disabled, title + " must be enabled");
    return button;
  }
  return { controller, logs, button, clock, unmount: () => act(() => root.unmount()),
    advance: ms => act(() => {
      now += ms;
      for (const [callback, delay] of clock) {
        if (delay > ms) clock.set(callback, delay - ms);
        else {
          clock.delete(callback);
          callback();
        }
      }
    }),
    click: title => act(async () => button(title).click()),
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

function phone() {
  const { provider } = extension("mobile");
  const paired = Promise.withResolvers();
  const signed = Promise.withResolvers();
  const request = provider.request.bind(provider);
  provider.connect = async () => {
    provider.emit("display_uri", "wc:fixture@2");
    await paired.promise;
    const [address] = await request({ method: "eth_requestAccounts" });
    provider.accounts = [address];
    provider.session = { namespaces: { eip155: { accounts: ["eip155:1:" + address] } } };
  };
  provider.request = async args => {
    if (args.method === "eth_accounts") return provider.accounts;
    if (args.method === "personal_sign") {
      await signed.promise;
    }
    return request(args);
  };
  return { provider, paired, signed };
}

function phoneOptions(...devices) {
  return {
    projectId: "fixture", walletConnectEnabled: true,
    createWalletConnectProvider: async () => devices.shift().provider
  };
}

test("phone pairing and signature both outlast the browser timeout", async t => {
  const device = phone();
  const { click, button, logs, clock, advance } = await mount(t, [], null, null, phoneOptions(device));
  await click("Mobile wallet");
  button("Cancel pairing");
  assert.deepEqual([...clock.values()], [300000]);
  await advance(91000);
  await act(async () => device.paired.resolve());
  await click("Sign this message");
  assert.equal(clock.size, 0);
  await advance(91000);
  button("Cancel");
  await act(async () => device.signed.resolve());
  assert.equal(logs.signedIn.length, 1);
});

test("cancel pairing returns to the start and a second phone can pair", async t => {
  const first = phone(), second = phone();
  const { click, logs, clock } = await mount(t, [], null, null, phoneOptions(first, second));
  await click("Mobile wallet");
  await click("Cancel pairing");
  assert.equal(clock.size, 0);
  await click("Mobile wallet");
  await act(async () => first.paired.resolve());
  assert.deepEqual(logs.messages, []);
  await act(async () => second.paired.resolve());
  await click("Sign this message");
  await act(async () => second.signed.resolve());
  assert.equal(logs.signedIn.length, 1);
  assert.equal(logs.signedIn[0].wallet, second.provider.accounts[0]);
});

test("first reconnect after lock accepts accountsChanged before eth_requestAccounts resolves", async t => {
  const a = extension("first");
  const { click, button, logs } = await mount(t, [a], a.provider);
  await click("Browser wallet");
  await click("Cancel");
  await act(async () => a.provider.emit("accountsChanged", []));
  const request = a.provider.request.bind(a.provider);
  a.provider.request = async args => {
    const accounts = await request(args);
    if (args.method === "eth_requestAccounts") a.provider.emit("accountsChanged", accounts);
    return accounts;
  };
  await click("Browser wallet");
  button("Sign this message");
  assert.equal(logs.messages.length, 2);
  await act(async () => a.provider.emit("accountsChanged", [Wallet.createRandom().address]));
  await click("Sign this message");
  assert.match(document.body.textContent, /Wallet changed/);
  assert.deepEqual(logs.verified, []);
});

for (const changed of [false, true]) {
  test("phone account event during signing " + (changed ? "rejects a different account" : "allows casing changes"), async t => {
    const device = phone();
    const { click, logs } = await mount(t, [], null, null, phoneOptions(device));
    await click("Mobile wallet");
    await act(async () => device.paired.resolve());
    await click("Sign this message");
    const [account] = device.provider.accounts;
    const next = changed ? Wallet.createRandom().address : account.toLowerCase();
    assert.notEqual(next, account);
    await act(async () => {
      device.provider.emit("accountsChanged", [next]);
      device.signed.resolve();
    });
    assert.equal(logs.verified.length, changed ? 0 : 1);
    assert.equal(logs.saved.length, changed ? 0 : 1);
    assert.equal(logs.signedIn.length, changed ? 0 : 1);
  });
}

test("late account approval cannot replace the newly signed-in extension or receive its transaction", async t => {
  const a = extension("first"), b = extension("second");
  const { click, controller, logs } = await mount(t, [a, b], a.provider);
  const pending = Promise.withResolvers();
  const request = a.provider.request.bind(a.provider);
  a.provider.request = async args => {
    if (args.method === "eth_requestAccounts") await pending.promise;
    return request(args);
  };
  await click("Browser wallet");
  await click("first");
  await click("Cancel");
  await click("Browser wallet");
  await click("second");
  await click("Sign this message");
  assert.equal(logs.signedIn.length, 1);
  await act(async () => pending.resolve());
  assert.equal(logs.messages.length, 1);
  assert.equal(JSON.parse(window.localStorage.getItem(wallets.WALLET_PROVIDER_STORAGE_KEY)).rdns, b.info.rdns);
  await controller.sendTransaction({});
  assert.deepEqual(a.provider.calls, ["eth_requestAccounts"]);
  assert.deepEqual(b.provider.calls, ["eth_requestAccounts", "personal_sign", "eth_sendTransaction"]);
});

for (const duplicate of [false, true]) {
  test("send refuses ambiguous " + (duplicate ? "duplicate rdns" : "legacy selection") + " with recovery steps", async t => {
    const a = extension("first"), b = extension("second");
    const selection = { version: 1, kind: "injected" };
    if (duplicate) selection.rdns = b.info.rdns = a.info.rdns;
    const { controller } = await mount(t, [a, b], a.provider, selection);
    await act(async () => assert.rejects(controller.sendTransaction({}), {
      message: "Choose a browser wallet: sign out, sign in again and pick the wallet to use."
    }));
    assert.deepEqual(a.provider.calls, []);
    assert.deepEqual(b.provider.calls, []);
  });
}

test("leaving during signature ignores a valid late reply", async t => {
  const a = extension("first");
  const { click, logs, unmount } = await mount(t, [a], a.provider);
  await click("Browser wallet");
  const pending = Promise.withResolvers();
  const request = a.provider.request.bind(a.provider);
  a.provider.request = args => pending.promise.then(() => request(args));
  await click("Sign this message");
  await unmount();
  await act(async () => pending.resolve());
  assert.equal(a.provider.text, logs.messages[0]);
  assert.deepEqual(logs.verified, []);
  assert.deepEqual(logs.saved, []);
  assert.deepEqual(logs.signedIn, []);
});

test("slow phone restore cannot displace an explicitly connected browser wallet", async t => {
  const a = extension("first");
  const device = phone();
  device.paired.resolve();
  await device.provider.connect();
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  device.provider.request = async () => {
    started.resolve();
    await release.promise;
    return device.provider.accounts;
  };
  const { controller, click } = await mount(t, [a], a.provider,
    { version: 1, kind: "walletconnect" }, phoneOptions(device));
  let restore;
  await act(async () => {
    restore = controller.restore();
    await started.promise;
  });
  await click("Browser wallet");
  await act(async () => {
    release.resolve();
    assert.equal(await restore, null);
  });
  assert.equal((await controller.getActive()).provider, a.provider);
  await controller.sendTransaction({});
  assert.equal(a.provider.calls.at(-1), "eth_sendTransaction");
});

test("Cancel stops a pending phone signature even if it later succeeds", async t => {
  const device = phone();
  const { click, logs, button } = await mount(t, [], null, null, phoneOptions(device));
  await click("Mobile wallet");
  await act(async () => device.paired.resolve());
  await click("Sign this message");
  await click("Cancel");
  button("Mobile wallet");
  await act(async () => device.signed.resolve());
  assert.equal(device.provider.text, logs.messages[0]);
  assert.deepEqual(logs.verified, []);
  assert.deepEqual(logs.saved, []);
  assert.deepEqual(logs.signedIn, []);
});
