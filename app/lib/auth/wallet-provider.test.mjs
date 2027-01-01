import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { Interface } from "ethers";

import { claimActionReadiness } from "../work/claim-readiness.js";
import { withdrawalTransactionFromIntent } from "../work/wallet-transaction.js";
import { completeSiwe, prepareSiwe } from "./siwe-core.js";
import {
  HUB_CHAIN_ID,
  HUB_CHAIN_REFERENCE,
  WALLET_PROVIDER_STORAGE_KEY,
  WalletPairingExpiredError,
  createWalletProviderController,
} from "./wallet-provider.js";

const WALLET = "0x1111111111111111111111111111111111111111";
const TARGET = "0x2222222222222222222222222222222222222222";

class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, value); }
  removeItem(key) { this.values.delete(key); }
}

class MockProvider {
  constructor({ connected = false, chains = [HUB_CHAIN_REFERENCE], connectPending = false } = {}) {
    this.connected = connected;
    this.accounts = [WALLET];
    this.session = connected ? this.makeSession(chains) : undefined;
    this.chains = chains;
    this.connectPending = connectPending;
    this.listeners = new Map();
    this.requests = [];
    this.disconnectCalls = 0;
    this.signer = {
      abortPairingAttempt: () => { this.aborted = true; },
      cleanupPendingPairings: async () => undefined,
    };
  }

  makeSession(chains) {
    return {
      expiry: Math.floor(Date.now() / 1_000) + 3_600,
      namespaces: { eip155: { chains, methods: ["personal_sign", "eth_sendTransaction"], accounts: chains.map((chain) => `${chain}:${WALLET}`) } },
    };
  }

  on(event, listener) {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
  }

  emit(event, value) {
    for (const listener of this.listeners.get(event) ?? []) listener(value);
  }

  async connect(options) {
    this.connectOptions = options;
    const expiryTimestamp = Math.floor(Date.now() / 1_000) + 300;
    this.emit("display_uri", `wc:test@2?expiryTimestamp=${expiryTimestamp}&symKey=abc`);
    if (this.connectPending) return new Promise(() => undefined);
    this.connected = true;
    this.session = this.makeSession(this.chains);
  }

  async request(args) {
    this.requests.push(args);
    if (args.method === "eth_accounts" || args.method === "eth_requestAccounts") return this.accounts;
    if (args.method === "personal_sign") return "0xsigned";
    if (args.method === "eth_sendTransaction") return "0xtransaction";
    if (args.method === "eth_chainId") return `0x${HUB_CHAIN_ID.toString(16)}`;
    return null;
  }

  async disconnect() {
    this.disconnectCalls += 1;
    this.connected = false;
  }
}

function makeController({ provider = new MockProvider(), storage = new MemoryStorage(), schedule } = {}) {
  let initOptions;
  const controller = createWalletProviderController({
    currentWindow: () => ({ location: { origin: "https://app.averray.test" } }),
    storage: () => storage,
    projectId: "test-project-id",
    walletConnectEnabled: true,
    createWalletConnectProvider: async (options) => {
      initOptions = options;
      return provider;
    },
    // A failed assertion before disconnect must not keep the test process alive.
    schedule: schedule ?? ((fn, delay) => setTimeout(fn, delay).unref()),
  });
  return { controller, provider, storage, getInitOptions: () => initOptions };
}

function response(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

test("WalletConnect pairing offers Polkadot Hub and Ethereum and persists the selected transport", async () => {
  const { controller, provider, storage, getInitOptions } = makeController();
  const states = [];
  controller.subscribe((snapshot) => states.push(snapshot.status));

  const active = await controller.connect("walletconnect");
  assert.equal(active.kind, "walletconnect");
  assert.ok(states.includes("pairing"));
  assert.deepEqual(getInitOptions().optionalChains, [HUB_CHAIN_ID, 1]);
  assert.ok(getInitOptions().optionalMethods.includes("personal_sign"));
  assert.ok(getInitOptions().optionalMethods.includes("eth_sendTransaction"));
  assert.deepEqual(provider.connectOptions, { optionalChains: [HUB_CHAIN_ID, 1] });
  assert.deepEqual(getInitOptions().optionalEvents, ["accountsChanged", "chainChanged"]);
  assert.equal(getInitOptions().showQrModal, false);
  assert.deepEqual(JSON.parse(storage.getItem(WALLET_PROVIDER_STORAGE_KEY)), { version: 1, kind: "walletconnect" });

  await controller.disconnect();
  assert.equal(provider.disconnectCalls, 1);
  assert.equal(storage.getItem(WALLET_PROVIDER_STORAGE_KEY), null);
});

test("an existing WalletConnect session restores without pairing or signing", async () => {
  const storage = new MemoryStorage();
  storage.setItem(WALLET_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, kind: "walletconnect" }));
  const provider = new MockProvider({ connected: true });
  const { controller } = makeController({ provider, storage });

  const restored = await controller.restore();
  assert.equal(restored.kind, "walletconnect");
  assert.deepEqual(provider.requests.map(({ method }) => method), ["eth_accounts"]);
  assert.equal(controller.getSnapshot().status, "connected");
  await controller.disconnect();
});

test("a stale WalletConnect selection never opens an invisible pairing from a transaction path", async () => {
  const storage = new MemoryStorage();
  storage.setItem(WALLET_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, kind: "walletconnect" }));
  const provider = new MockProvider({ connected: false });
  let connectCalls = 0;
  provider.connect = async () => { connectCalls += 1; };
  const { controller } = makeController({ provider, storage });

  await assert.rejects(controller.getActive(), /pairing is no longer active/u);
  assert.equal(connectCalls, 0);
});

test("pairing expiry is named and never reaches a signature request", async () => {
  let expire;
  const provider = new MockProvider({ connectPending: true });
  const { controller } = makeController({
    provider,
    schedule: (callback) => {
      expire = callback;
      return 1;
    },
  });
  const connecting = controller.connect("walletconnect");
  await new Promise((resolve) => setImmediate(resolve));
  expire();
  await assert.rejects(connecting, WalletPairingExpiredError);
  assert.equal(controller.getSnapshot().errorCode, "wallet_pairing_expired");
  assert.equal(provider.requests.some(({ method }) => method === "personal_sign"), false);
});

test("no EVM account clears pairing and explains how to reconnect", async () => {
  const { controller } = makeController({ provider: new MockProvider({ chains: ["other:1"] }) });
  await assert.rejects(controller.connect("walletconnect"), /No EVM account/);
  assert.equal(controller.getSnapshot().status, "error");
  assert.equal(controller.getSnapshot().pairingUri, null);
  assert.equal(controller.getSnapshot().pairingExpiresAt, null);
});

test("WalletConnect expiry is distinct from explicit disconnect", async () => {
  const { controller, provider } = makeController();
  await controller.connect("walletconnect");
  provider.emit("session_delete", { topic: "expired" });
  assert.equal(controller.getSnapshot().status, "session_expired");
  assert.equal(controller.getSnapshot().errorCode, "wallet_session_expired");

  const second = makeController();
  await second.controller.connect("walletconnect");
  await second.controller.disconnect();
  assert.equal(second.controller.getSnapshot().status, "idle");
  assert.equal(second.controller.getSnapshot().errorCode, null);
});

test("provider readiness is transport-neutral and stays fail closed", () => {
  const base = {
    authenticated: false,
    publiclyListed: true,
    definitionReady: true,
    schemaReady: true,
    schemaFailed: false,
    walletChecksLoading: false,
    walletChecksFailed: false,
    eligible: true,
    refusalReason: null,
  };
  const injected = createWalletProviderController({
    currentWindow: () => ({ ethereum: new MockProvider() }),
  });
  const walletConnect = makeController().controller;
  const snapshots = {
    injected: injected.inspect(),
    walletconnect: walletConnect.inspect(),
  };
  for (const [transport, snapshot] of Object.entries(snapshots)) {
    assert.equal(
      claimActionReadiness({ ...base, providerAvailable: snapshot.availability === "available" }).enabled,
      true,
      `${transport} must satisfy the same provider readiness gate`
    );
  }
  assert.equal(claimActionReadiness({ ...base, providerAvailable: false }).enabled, false);
});

test("mock full loop pairs, signs SIWE, builds a withdrawal, and sends it over the same provider", async () => {
  const { controller, provider } = makeController();
  const active = await controller.connect("walletconnect");
  const fetcher = async (url) => url.endsWith("/nonce")
    ? response(200, { message: "app.averray.test wants you to sign in\nNonce: abc" })
    : response(200, { token: "jwt", wallet: WALLET, expiresAt: "2099-01-01T00:00:00.000Z", roles: ["worker"] });
  const prepared = await prepareSiwe({ provider: active.provider, fetcher, nonceUrl: "https://api.test/auth/nonce" });
  const session = await completeSiwe({ prepared, fetcher, verifyUrl: "https://api.test/auth/verify" });
  assert.equal(session.wallet, WALLET);

  const buildWithdrawal = async () => ({
    chainId: HUB_CHAIN_ID,
    templates: [{ step: "withdraw", unsigned: true, from: WALLET, to: TARGET, data: "0x1234" }],
  });
  const intent = await buildWithdrawal();
  const transaction = withdrawalTransactionFromIntent(intent, session.wallet);
  assert.ok(transaction);
  assert.equal(await controller.sendTransaction(transaction), "0xtransaction");

  assert.deepEqual(
    provider.requests.map(({ method }) => method),
    ["eth_accounts", "eth_requestAccounts", "personal_sign", "eth_chainId", "eth_sendTransaction"]
  );
  await controller.disconnect();
});

import { EthereumProvider } from "@walletconnect/ethereum-provider";
import { sendPreparedArbitration } from "../chain/arbitration.js";
import * as walletModule from "./wallet-provider.js";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

function loadFunding() {
  const source = readFileSync(new URL("../wallet/funding.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022
  } }).outputText;
  const exports = {};
  const require = createRequire(import.meta.url);
  Function("exports", "require", code)(exports, key =>
    key === "@/lib/auth/wallet-provider.js" ? walletModule : require(key));
  return exports;
}
const funding = loadFunding();
const refused = { message: "This connection can sign in but can't send transactions on Polkadot Hub. Add the Polkadot Hub network in your wallet and connect again, or use a browser wallet." };

function installed(chains, methods, restore = false) {
  const storage = new MemoryStorage();
  if (restore) storage.setItem(WALLET_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, kind: "walletconnect" }));
  const provider = new EthereumProvider();
  const accounts = chains.map(id => `eip155:${id}:${id === 1 ? TARGET : WALLET}`);
  const session = { namespaces: { eip155: { accounts, chains: chains.map(id => "eip155:" + id), methods } } };
  const calls = [];
  const signer = Object.assign(new EventEmitter(), {
    client: { core: { relayer: { connected: restore }, storage: { setItem() {} } } },
    session: restore ? session : undefined,
    chain: "eip155:" + chains[0],
    setDefaultChain(chain) { this.chain = chain; },
    async connect(options) { this.proposal = options; return this.session = session; },
    async request({ method }, chain) {
      calls.push([method, chain]);
      if (method === "eth_chainId") return Number(this.chain.split(":")[1]);
      if (["eth_accounts", "eth_requestAccounts"].includes(method)) return accounts
        .filter(item => item.startsWith(this.chain + ":")).map(item => item.split(":")[2]);
      if (method === "wallet_switchEthereumChain") { this.chain = chain; return null; }
      if (method === "personal_sign") return "signed";
      if (method === "eth_sendTransaction") return "sent";
      throw new Error(method);
    }
  });
  const controller = createWalletProviderController({
    projectId: "test", walletConnectEnabled: true, storage: () => storage,
    createWalletConnectProvider: async options => {
      provider.rpc = provider.getRpcConfig(options);
      provider.signer = signer;
      provider.registerEventListeners();
      provider.chainId = chains[0];
      if (restore) provider.setAccounts(accounts);
      return provider;
    }
  });
  return { controller, provider, calls, signer };
}

test("installed WalletConnect sends only optional namespaces and a sign-only session cannot send", async () => {
  const { controller, provider, calls, signer } = installed([1], ["personal_sign"]);
  const active = await controller.connect("walletconnect");
  assert.equal(active.account, TARGET);
  assert.deepEqual(signer.proposal.namespaces, {});
  const optional = signer.proposal.optionalNamespaces.eip155;
  assert.deepEqual(optional.chains, [HUB_CHAIN_REFERENCE, "eip155:1"]);
  assert.deepEqual(new Set(optional.methods), new Set(["eth_accounts", "eth_requestAccounts", "eth_chainId",
    "eth_sendTransaction", "personal_sign", "wallet_addEthereumChain", "wallet_switchEthereumChain"]));
  assert.deepEqual(new Set(optional.events), new Set(["accountsChanged", "chainChanged"]));
  const fetcher = async url => url === "nonce" ? response(200, { message: "sign" })
    : response(200, { token: "ok", expiresAt: new Date(Date.now() + 60000).toISOString() });
  const prepared = await prepareSiwe({ provider, fetcher, nonceUrl: "nonce" });
  assert.equal((await completeSiwe({ prepared, fetcher, verifyUrl: "verify" })).wallet, TARGET);
  assert.deepEqual(calls.at(-1), ["personal_sign", "eip155:1"]);
  calls.length = 0;
  await assert.rejects(controller.sendTransaction({}), refused);
  await assert.rejects(sendPreparedArbitration({ provider, getLive: assert.fail }), refused);
  await assert.rejects(funding.ensureWalletReady(provider, { expectedWallet: TARGET, chainId: HUB_CHAIN_ID }), refused);
  await assert.rejects(funding.sendApprove(provider, TARGET, TARGET, WALLET, 1n), refused);
  assert.deepEqual(calls, []);
  for (const screen of ["work/WorkWithdrawal", "work/WorkAccountDeposit", "poster/FundingFlow"]) {
    const source = readFileSync(new URL("../../components/" + screen + ".tsx", import.meta.url), "utf8");
    assert.match(source, /await ensureWalletReady\(provider,/u);
    if (screen.startsWith("work/")) assert.match(source, /await sendWalletTransaction\(/u);
  }
});

function changeToEthereum({ signer, provider, calls }) {
  signer.emit("session_event", { params: { chainId: "eip155:1", event: { name: "chainChanged", data: 1 } } });
  assert.equal(provider.chainId, 1);
  calls.length = 0;
}

const sends = {
  ruling({ controller, provider }) {
    const decoded = { jobId: "0x" + "11".repeat(32), workerPayout: "1", reasonCode: "0x" + "22".repeat(32), metadataURI: "" };
    const abi = new Interface(["function resolveDispute(bytes32,uint256,bytes32,string)"]);
    const common = { chainId: HUB_CHAIN_ID, arbitrator: WALLET, preparationId: "current" };
    return sendPreparedArbitration({
      provider, sendTransaction: controller.sendTransaction,
      prepared: { ...common, to: TARGET, decoded, data: abi.encodeFunctionData("resolveDispute", Object.values(decoded)) },
      getLive: async () => ({ ...common, state: 5, escrow: TARGET, remainingPayoutRaw: "1" })
    });
  },
  async deposit({ controller, provider }) {
    const { account } = await funding.ensureWalletReady(provider, { expectedWallet: WALLET, chainId: HUB_CHAIN_ID });
    return controller.sendTransaction({ from: account, to: TARGET });
  },
  funding({ provider }) {
    return funding.sendApprove(provider, WALLET, TARGET, TARGET, 1n);
  }
};

for (const restore of [false, true]) {
  for (const [name, send] of Object.entries(sends)) {
    test(name + " reselects only an approved Hub after chainChanged on " + (restore ? "restore" : "pairing"), async () => {
      for (const chains of [[1], [1, HUB_CHAIN_ID]]) {
        const fixture = installed(chains, ["personal_sign", "eth_sendTransaction"], restore);
        const { controller, calls } = fixture;
        await (restore ? controller.restore() : controller.connect("walletconnect"));
        changeToEthereum(fixture);
        if (chains.length === 1) {
          await assert.rejects(send(fixture), refused);
          assert.deepEqual(calls, []);
        } else {
          await send(fixture);
          assert.deepEqual(calls.filter(([method]) => method === "eth_sendTransaction"),
            [["eth_sendTransaction", HUB_CHAIN_REFERENCE]]);
        }
      }
    });
  }
  test("Hub is selected on both provider layers " + (restore ? "after restore" : "after pairing"), async () => {
    const { controller, provider, signer, calls } = installed([1, HUB_CHAIN_ID], ["personal_sign", "eth_sendTransaction"], restore);
    const active = await (restore ? controller.restore() : controller.connect("walletconnect"));
    if (restore) assert.equal(signer.proposal, undefined);
    assert.equal(active.account, WALLET);
    assert.equal(provider.chainId, HUB_CHAIN_ID);
    assert.deepEqual(provider.accounts, [WALLET]);
    assert.equal(signer.chain, HUB_CHAIN_REFERENCE);
    assert.equal(await controller.sendTransaction({}), "sent");
    assert.deepEqual(calls.at(-1), ["eth_sendTransaction", HUB_CHAIN_REFERENCE]);
    signer.chain = "eip155:1";
    await assert.rejects(controller.sendTransaction({}), refused);
    assert.equal(calls.at(-1)[0], "eth_chainId");
  });
  test("Ethereum alone still signs " + (restore ? "after restore" : "after pairing"), async () => {
    const { controller, calls } = installed([1], ["personal_sign", "eth_sendTransaction"], restore);
    const active = await (restore ? controller.restore() : controller.connect("walletconnect"));
    assert.equal(active.account, TARGET);
    calls.length = 0;
    await assert.rejects(controller.sendTransaction({}), refused);
    assert.deepEqual(calls, []);
  });
}

test("chainChanged cannot trigger reselection without send permission or for another target", async () => {
  for (const [methods, target] of [[["personal_sign"], HUB_CHAIN_ID], [["personal_sign", "eth_sendTransaction"], 1]]) {
    const fixture = installed([1, HUB_CHAIN_ID], methods);
    await fixture.controller.connect("walletconnect");
    changeToEthereum(fixture);
    await assert.rejects(walletModule.assertWalletCanSend(fixture.provider, target), refused);
    assert.equal(fixture.provider.chainId, 1);
    assert.deepEqual(fixture.calls, []);
  }
});

test("Hub without send permission never forwards a transaction or probes RPC", async () => {
  const { controller, calls } = installed([HUB_CHAIN_ID], ["personal_sign"]);
  await controller.connect("walletconnect");
  calls.length = 0;
  await assert.rejects(controller.sendTransaction({}), refused);
  assert.deepEqual(calls, []);
});

test("Hub without eth_sendTransaction refuses even if another namespace granted it", async () => {
  const provider = {
    isWalletConnect: true,
    chainId: HUB_CHAIN_ID,
    session: {
      namespaces: {
        [HUB_CHAIN_REFERENCE]: {
          accounts: [`${HUB_CHAIN_REFERENCE}:${WALLET}`],
          methods: ["personal_sign"],
        },
        "eip155:1": {
          accounts: [`eip155:1:${TARGET}`],
          methods: ["personal_sign", "eth_sendTransaction"],
        },
      },
    },
    request: async () => {
      throw new Error("Hub send permission must be read from the Hub namespace");
    },
  };
  await assert.rejects(walletModule.assertWalletCanSend(provider), refused);
});

test("pairing offers clipboard handoff without persisting or logging the link", () => {
  const source = readFileSync(new URL("../../components/auth/WalletSignInFlow.tsx", import.meta.url), "utf8");
  assert.match(source, /navigator.clipboard.writeText\(uri\)/);
  assert.match(source, /Copy pairing link/);
  assert.doesNotMatch(source, /localStorage|sessionStorage|console\.|Waiting for MetaMask/);
});
