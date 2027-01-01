import assert from "node:assert/strict";
import test from "node:test";

import {
  WalletSelectionRequiredError,
  createWalletProviderController,
} from "./wallet-provider.js";

const METAMASK = "0x1111111111111111111111111111111111111111";
const TALISMAN = "0x2222222222222222222222222222222222222222";

class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, value); }
  removeItem(key) { this.values.delete(key); }
}

class MockWindow extends EventTarget {
  constructor(extras = {}) {
    super();
    this.location = { origin: "https://app.averray.test" };
    Object.assign(this, extras);
  }
}

class MockProvider {
  constructor(account) {
    this.account = account;
    this.requests = [];
  }

  async request(args) {
    this.requests.push(args);
    if (args.method === "eth_requestAccounts" || args.method === "eth_accounts") return [this.account];
    if (args.method === "personal_sign") return "0xsigned";
    return null;
  }
}

function announce(host, info, provider) {
  host.dispatchEvent(new CustomEvent("eip6963:announceProvider", {
    detail: Object.freeze({ info, provider }),
  }));
}

function makeController(host, storage = new MemoryStorage()) {
  return createWalletProviderController({
    currentWindow: () => host,
    storage: () => storage,
  });
}

test("EIP-6963 discovery requests announcements and prefers them over window.ethereum", async () => {
  const ethereum = new MockProvider(METAMASK);
  const talisman = new MockProvider(TALISMAN);
  const host = new MockWindow({ ethereum });
  host.addEventListener("eip6963:requestProvider", () => {
    announce(host, {
      uuid: "11111111-1111-4111-8111-111111111111",
      name: "Talisman",
      icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      rdns: "xyz.talisman",
    }, talisman);
  });

  const controller = makeController(host);
  const snapshot = controller.inspect();
  assert.equal(snapshot.injectedAvailable, true);
  assert.deepEqual(snapshot.injectedWallets.map((wallet) => wallet.rdns), ["xyz.talisman"]);

  const active = await controller.connect("injected");
  assert.equal(active.account, TALISMAN);
  assert.equal(talisman.requests[0].method, "eth_requestAccounts");
  assert.equal(ethereum.requests.length, 0);
});

test("more than one announced wallet requires an explicit picker choice", async () => {
  const metamask = new MockProvider(METAMASK);
  const talisman = new MockProvider(TALISMAN);
  const host = new MockWindow({ ethereum: metamask, talismanEth: talisman });
  host.addEventListener("eip6963:requestProvider", () => {
    announce(host, {
      uuid: "11111111-1111-4111-8111-111111111111",
      name: "MetaMask",
      icon: "data:image/png;base64,aaa",
      rdns: "io.metamask",
    }, metamask);
    announce(host, {
      uuid: "22222222-2222-4222-8222-222222222222",
      name: "Talisman",
      icon: "data:image/png;base64,bbb",
      rdns: "xyz.talisman",
    }, talisman);
  });

  const controller = makeController(host);
  const snapshot = controller.inspect();
  assert.equal(snapshot.injectedWallets.length, 2);
  await assert.rejects(controller.connect("injected"), WalletSelectionRequiredError);

  const active = await controller.connect("injected", "xyz.talisman");
  assert.equal(active.account, TALISMAN);
  assert.equal(talisman.requests[0].method, "eth_requestAccounts");
  assert.equal(metamask.requests.length, 0);
});

test("window.ethereum remains the fallback when no wallet announces, and Talisman is reachable beside it", async () => {
  const ethereum = new MockProvider(METAMASK);
  const onlyEthereum = makeController(new MockWindow({ ethereum }));
  assert.equal(onlyEthereum.inspect().injectedWallets[0].rdns, "window.ethereum");
  assert.equal((await onlyEthereum.connect("injected")).account, METAMASK);

  const talisman = new MockProvider(TALISMAN);
  const both = makeController(new MockWindow({ ethereum, talismanEth: talisman }));
  const wallets = both.inspect().injectedWallets;
  assert.deepEqual(wallets.map((wallet) => wallet.rdns).sort(), ["window.ethereum", "xyz.talisman"]);
  await assert.rejects(both.connect("injected"), WalletSelectionRequiredError);
  assert.equal((await both.connect("injected", "fallback:window.talismanEth")).account, TALISMAN);
});
