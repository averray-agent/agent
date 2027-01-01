"use client";

export const HUB_CHAIN_ID = 420420419;
export const HUB_CHAIN_REFERENCE = `eip155:${HUB_CHAIN_ID}`;
export const WALLET_PROVIDER_STORAGE_KEY = "averray:wallet-provider:v1";

const OPTIONAL_METHODS = [
  "eth_accounts",
  "eth_requestAccounts",
  "eth_chainId",
  "eth_sendTransaction",
  "personal_sign",
  "wallet_addEthereumChain",
  "wallet_switchEthereumChain",
];
const OPTIONAL_EVENTS = ["accountsChanged", "chainChanged"];
const DEFAULT_PAIRING_LIFETIME_MS = 5 * 60 * 1_000;

export class WalletUnavailableError extends Error {
  constructor(message = "No wallet provider is available. Connect your wallet and retry.") {
    super(message);
    this.name = "WalletUnavailableError";
    this.code = "wallet_provider_unavailable";
  }
}

export class WalletConnectDisabledError extends Error {
  constructor() {
    super("WalletConnect mobile signing is not enabled yet.");
    this.name = "WalletConnectDisabledError";
    this.code = "walletconnect_disabled";
  }
}

export class WalletChainRefusedError extends Error {
  constructor() {
    super(`The wallet declined the requested chain. Switch the wallet network to Polkadot Hub (${HUB_CHAIN_REFERENCE}) and retry.`);
    this.name = "WalletChainRefusedError";
    this.code = "wallet_chain_refused";
  }
}

export class WalletPairingExpiredError extends Error {
  constructor() {
    super("The wallet pairing expired before approval. No signature was made.");
    this.name = "WalletPairingExpiredError";
    this.code = "wallet_pairing_expired";
  }
}

export class WalletPairingCancelledError extends Error {
  constructor() {
    super("Wallet pairing cancelled.");
    this.name = "WalletPairingCancelledError";
    this.code = "wallet_pairing_cancelled";
  }
}

export class WalletSelectionRequiredError extends Error {
  constructor() {
    super("More than one browser wallet is available. Choose which wallet to use.");
    this.name = "WalletSelectionRequiredError";
    this.code = "wallet_selection_required";
  }
}

const EIP6963_ANNOUNCE = "eip6963:announceProvider";
const EIP6963_REQUEST = "eip6963:requestProvider";
const FALLBACK_ETHEREUM_UUID = "fallback:window.ethereum";
const FALLBACK_TALISMAN_UUID = "fallback:window.talismanEth";

function browserWindow() {
  return typeof window === "undefined" ? undefined : window;
}

function browserStorage() {
  const currentWindow = browserWindow();
  try {
    return currentWindow?.localStorage;
  } catch {
    return undefined;
  }
}

function isEip1193Provider(provider) {
  return Boolean(provider && typeof provider.request === "function");
}

function injectedProvider(currentWindow = browserWindow()) {
  const provider = currentWindow?.ethereum;
  return isEip1193Provider(provider) ? provider : null;
}

function publicWalletInfo(detail) {
  const icon = typeof detail.info?.icon === "string" && detail.info.icon.startsWith("data:image/")
    ? detail.info.icon
    : "";
  return {
    uuid: String(detail.info.uuid),
    name: String(detail.info.name || "Browser wallet"),
    icon,
    rdns: String(detail.info.rdns || detail.info.uuid),
  };
}

function fallbackInjectedWallets(currentWindow) {
  const wallets = [];
  if (isEip1193Provider(currentWindow?.ethereum)) {
    wallets.push({
      info: {
        uuid: FALLBACK_ETHEREUM_UUID,
        name: currentWindow.ethereum.isMetaMask ? "MetaMask" : "Browser wallet",
        icon: "",
        rdns: "window.ethereum",
      },
      provider: currentWindow.ethereum,
    });
  }
  // Talisman historically injects window.talismanEth and leaves window.ethereum
  // to MetaMask, so a window.ethereum-only fallback never reaches Talisman.
  if (isEip1193Provider(currentWindow?.talismanEth)
      && currentWindow.talismanEth !== currentWindow?.ethereum) {
    wallets.push({
      info: {
        uuid: FALLBACK_TALISMAN_UUID,
        name: "Talisman",
        icon: "",
        rdns: "xyz.talisman",
      },
      provider: currentWindow.talismanEth,
    });
  }
  return wallets;
}

function safeParseSelection(storage) {
  if (!storage) return null;
  try {
    const value = JSON.parse(storage.getItem(WALLET_PROVIDER_STORAGE_KEY) ?? "null");
    if (value?.version !== 1 || !["injected", "walletconnect"].includes(value.kind)) return null;
    return {
      kind: value.kind,
      rdns: typeof value.rdns === "string" && value.rdns ? value.rdns : null,
    };
  } catch {
    return null;
  }
}

function writeSelection(storage, selection) {
  if (!storage) return;
  if (!selection) {
    storage.removeItem(WALLET_PROVIDER_STORAGE_KEY);
    return;
  }
  const payload = { version: 1, kind: selection.kind };
  if (selection.rdns) payload.rdns = selection.rdns;
  storage.setItem(WALLET_PROVIDER_STORAGE_KEY, JSON.stringify(payload));
}

function asError(value) {
  return value instanceof Error ? value : new Error(String(value));
}

function errorCode(value) {
  return value && typeof value === "object" && "code" in value ? Number(value.code) : null;
}

function isChainRefusal(value) {
  const message = asError(value).message.toLowerCase();
  return errorCode(value) === 4902
    || /unsupported chain|unsupported namespace|requested chain|chain.*reject|chain.*declin/u.test(message);
}

function pairingExpiryFromUri(uri, now) {
  try {
    const query = uri.split("?")[1] ?? "";
    const expirySeconds = Number(new URLSearchParams(query).get("expiryTimestamp"));
    return Number.isFinite(expirySeconds) && expirySeconds > 0
      ? expirySeconds * 1_000
      : now() + DEFAULT_PAIRING_LIFETIME_MS;
  } catch {
    return now() + DEFAULT_PAIRING_LIFETIME_MS;
  }
}

const OPTIONAL_CHAINS = [HUB_CHAIN_ID, 1];
const pairedProviders = new WeakSet();
const SIGN_ONLY = "This connection can sign in but can't send transactions on Polkadot Hub. Add the Polkadot Hub network in your wallet and connect again, or use a browser wallet.";

function approvedAccounts(provider) {
  return Object.entries(provider.session?.namespaces ?? {}).flatMap(([key, namespace]) =>
    (namespace.accounts ?? []).filter(account => /^eip155:[0-9]+:0x[0-9a-fA-F]{40}$/u.test(account)
      && (key === "eip155" || account.startsWith(key + ":"))).map(account => ({ account, namespace })));
}

async function selectSessionAccount(provider) {
  const approved = approvedAccounts(provider);
  const selected = approved.find(({ account }) => account.startsWith(HUB_CHAIN_REFERENCE + ":")) ?? approved[0];
  if (!selected) throw new WalletUnavailableError("No EVM account was approved. Reconnect and select an Ethereum or Polkadot Hub account.");
  const [, id] = selected.account.split(":");
  const chain = `eip155:${id}`;
  // In 2.19.1 the signer owns eth_chainId, while EthereumProvider routes
  // requests and filters accounts using its own first-approved chain.
  provider.signer?.setDefaultChain?.(chain);
  if (Number(provider.chainId) !== Number(id)) provider.setChainIds?.([chain]);
  provider.setAccounts?.(approved.map(({ account }) => account));
  const accounts = await provider.request({ method: "eth_accounts" });
  const account = firstAccount(provider, accounts);
  if (!account || !approved.some(entry => entry.account.toLowerCase() === `${chain}:${account.toLowerCase()}`)) {
    throw new WalletUnavailableError("No approved account is active. Reconnect your wallet.");
  }
  return account;
}

export async function assertWalletCanSend(provider, targetChain = HUB_CHAIN_ID) {
  if (!pairedProviders.has(provider) && !provider.session && !provider.isWalletConnect) return;
  const allowed = approvedAccounts(provider).some(({ account, namespace }) =>
    account.startsWith(HUB_CHAIN_REFERENCE + ":") && namespace.methods?.includes("eth_sendTransaction"));
  // A mobile wallet can announce its current network after pairing or restore.
  if (allowed && targetChain === HUB_CHAIN_ID &&
      provider.chainId != null && Number(provider.chainId) !== HUB_CHAIN_ID) {
    await selectSessionAccount(provider);
  }
  if (!allowed || targetChain !== HUB_CHAIN_ID ||
      (provider.chainId != null && Number(provider.chainId) !== HUB_CHAIN_ID) ||
      Number(await provider.request({ method: "eth_chainId" })) !== HUB_CHAIN_ID) {
    throw new WalletUnavailableError(SIGN_ONLY);
  }
}

function firstAccount(provider, requestedAccounts) {
  const accounts = Array.isArray(requestedAccounts) ? requestedAccounts : provider?.accounts;
  return Array.isArray(accounts) && typeof accounts[0] === "string" ? accounts[0] : null;
}

function walletConnectSessionExpiry(provider) {
  const seconds = Number(provider?.session?.expiry);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : null;
}

async function createBrowserWalletConnectProvider(options) {
  const module = await import("@walletconnect/ethereum-provider");
  const EthereumProvider = module.default;
  return EthereumProvider.init(options);
}

/**
 * The one transport-neutral wallet boundary used by SIWE, readiness, and
 * unsigned transaction flows. Dependencies are injectable so the real pairing
 * lifecycle can be drilled without a relay or a browser extension.
 */
export function createWalletProviderController({
  currentWindow = browserWindow,
  storage = browserStorage,
  projectId = "",
  walletConnectEnabled = false,
  createWalletConnectProvider = createBrowserWalletConnectProvider,
  now = Date.now,
  schedule = setTimeout,
  cancelSchedule = clearTimeout,
} = {}) {
  const listeners = new Set();
  let activeProvider = null;
  let activeKind = null;
  let pendingProvider = null;
  let rejectPendingPairing = null;
  let restorePromise = null;
  let explicitDisconnect = false;
  let pairingTimer = null;
  let sessionTimer = null;
  const announcedWallets = new Map();
  let discoveryStarted = false;
  let selectedInjectedId = null;
  let state = {
    availability: "checking",
    status: "idle",
    kind: null,
    account: null,
    pairingUri: null,
    pairingExpiresAt: null,
    sessionExpiresAt: null,
    injectedAvailable: false,
    injectedWallets: [],
    selectedWalletId: null,
    walletConnectAvailable: Boolean(walletConnectEnabled && projectId),
    errorCode: null,
    errorMessage: null,
  };

  function emit(patch) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  }

  function startDiscovery() {
    const host = currentWindow();
    if (!host?.addEventListener || discoveryStarted) return;
    discoveryStarted = true;
    host.addEventListener(EIP6963_ANNOUNCE, (event) => {
      const detail = event?.detail;
      if (!detail?.info?.uuid || !isEip1193Provider(detail.provider)) return;
      const key = String(detail.info.rdns || detail.info.uuid);
      announcedWallets.set(key, {
        info: publicWalletInfo(detail),
        provider: detail.provider,
      });
      inspect();
    });
    host.dispatchEvent?.(new Event(EIP6963_REQUEST));
  }

  function listInjectedWallets() {
    startDiscovery();
    if (announcedWallets.size > 0) return [...announcedWallets.values()];
    return fallbackInjectedWallets(currentWindow());
  }

  function resolveInjectedWallet(walletId) {
    const wallets = listInjectedWallets();
    if (walletId) {
      return wallets.find((wallet) => wallet.info.uuid === walletId || wallet.info.rdns === walletId) ?? null;
    }
    if (selectedInjectedId) {
      const selected = wallets.find((wallet) => wallet.info.uuid === selectedInjectedId || wallet.info.rdns === selectedInjectedId);
      if (selected) return selected;
    }
    const stored = safeParseSelection(storage());
    if (stored?.kind === "injected" && stored.rdns) {
      const remembered = wallets.find((wallet) => wallet.info.rdns === stored.rdns);
      if (remembered) return remembered;
    }
    if (wallets.length === 1) return wallets[0];
    return null;
  }

  function inspect() {
    const wallets = listInjectedWallets();
    const hasInjected = wallets.length > 0 || Boolean(injectedProvider(currentWindow()));
    const hasWalletConnect = Boolean(walletConnectEnabled && projectId);
    emit({
      availability: hasInjected || hasWalletConnect ? "available" : "unavailable",
      injectedAvailable: hasInjected,
      injectedWallets: wallets.map((wallet) => wallet.info),
      selectedWalletId: selectedInjectedId,
      walletConnectAvailable: hasWalletConnect,
    });
    return state;
  }

  function clearPairingTimer() {
    if (pairingTimer !== null) cancelSchedule(pairingTimer);
    pairingTimer = null;
  }

  function clearSessionTimer() {
    if (sessionTimer !== null) cancelSchedule(sessionTimer);
    sessionTimer = null;
  }

  function markWalletSessionExpired() {
    clearSessionTimer();
    activeProvider = null;
    emit({
      status: "session_expired",
      kind: "walletconnect",
      account: null,
      pairingUri: null,
      pairingExpiresAt: null,
      sessionExpiresAt: null,
      errorCode: "wallet_session_expired",
      errorMessage: "Your wallet pairing expired. Reconnect your wallet to continue.",
    });
  }

  function scheduleSessionExpiry(provider) {
    clearSessionTimer();
    const expiresAt = walletConnectSessionExpiry(provider);
    if (!expiresAt) return null;
    const delay = Math.max(0, expiresAt - now());
    sessionTimer = schedule(markWalletSessionExpired, delay);
    return expiresAt;
  }

  function attachProviderEvents(provider, kind) {
    if (typeof provider?.on !== "function") return;
    provider.on("accountsChanged", (accounts) => {
      emit({ account: firstAccount(provider, accounts) });
    });
    if (kind !== "walletconnect") return;
    provider.on("session_delete", () => {
      if (!explicitDisconnect) markWalletSessionExpired();
    });
    provider.on("disconnect", () => {
      if (explicitDisconnect) return;
      markWalletSessionExpired();
    });
  }

  async function initWalletConnect() {
    if (!walletConnectEnabled || !projectId) throw new WalletConnectDisabledError();
    const provider = await createWalletConnectProvider({
      projectId,
      optionalChains: OPTIONAL_CHAINS,
      optionalMethods: OPTIONAL_METHODS,
      optionalEvents: OPTIONAL_EVENTS,
      showQrModal: false,
      metadata: {
        name: "Averray",
        description: "Averray wallet signing",
        url: currentWindow()?.location?.origin ?? "https://app.averray.com",
        icons: ["https://averray.com/favicon.svg"],
      },
    });
    pairedProviders.add(provider);
    return provider;
  }

  async function connectInjected(walletId) {
    inspect();
    const wallets = listInjectedWallets();
    const selected = resolveInjectedWallet(walletId);
    if (!selected) {
      if (wallets.length > 1) throw new WalletSelectionRequiredError();
      throw new WalletUnavailableError("No browser wallet provider was detected. Install or open a wallet browser and retry.");
    }
    const provider = selected.provider;
    emit({
      status: "connecting",
      kind: "injected",
      selectedWalletId: selected.info.uuid,
      errorCode: null,
      errorMessage: null,
    });
    const accounts = await provider.request({ method: "eth_requestAccounts" });
    const account = firstAccount(provider, accounts);
    if (!account) throw new WalletUnavailableError("The browser wallet returned no account. Unlock it and retry.");
    activeProvider = provider;
    activeKind = "injected";
    selectedInjectedId = selected.info.uuid;
    attachProviderEvents(provider, activeKind);
    writeSelection(storage(), { kind: activeKind, rdns: selected.info.rdns });
    emit({ status: "connected", kind: activeKind, account, selectedWalletId: selectedInjectedId });
    return { kind: activeKind, provider, account };
  }

  async function connectWalletConnect() {
    emit({
      status: "connecting",
      kind: "walletconnect",
      pairingUri: null,
      pairingExpiresAt: null,
      errorCode: null,
      errorMessage: null,
    });
    try {
      const provider = await initWalletConnect();
      pendingProvider = provider;
      attachProviderEvents(provider, "walletconnect");
      const pairingFailure = new Promise((_, reject) => {
        rejectPendingPairing = reject;
      });
      provider.on?.("display_uri", (uri) => {
        const expiresAt = pairingExpiryFromUri(uri, now);
        clearPairingTimer();
        pairingTimer = schedule(() => {
          provider.signer?.abortPairingAttempt?.();
          rejectPendingPairing?.(new WalletPairingExpiredError());
        }, Math.max(0, expiresAt - now()));
        emit({ status: "pairing", pairingUri: uri, pairingExpiresAt: expiresAt });
      });

      if (!provider.session) {
        await Promise.race([
          provider.connect({ optionalChains: OPTIONAL_CHAINS }),
          pairingFailure,
        ]);
      }
      clearPairingTimer();
      rejectPendingPairing = null;
      pendingProvider = null;
      const account = await selectSessionAccount(provider);
      activeProvider = provider;
      activeKind = "walletconnect";
      writeSelection(storage(), { kind: activeKind });
      const sessionExpiresAt = scheduleSessionExpiry(provider);
      emit({
        status: "connected",
        kind: activeKind,
        account,
        pairingUri: null,
        pairingExpiresAt: null,
        sessionExpiresAt,
      });
      return { kind: activeKind, provider, account };
    } catch (cause) {
      clearPairingTimer();
      rejectPendingPairing = null;
      pendingProvider = null;
      if (cause instanceof WalletPairingCancelledError) throw cause;
      if (cause instanceof WalletPairingExpiredError) {
        emit({
          status: "pairing_expired",
          pairingUri: null,
          errorCode: cause.code,
          errorMessage: cause.message,
        });
        throw cause;
      }
      const error = isChainRefusal(cause) ? new WalletChainRefusedError() : asError(cause);
      emit({
        pairingUri: null, pairingExpiresAt: null,
        status: error instanceof WalletChainRefusedError ? "chain_refused" : "error",
        errorCode: error.code ?? "wallet_connection_failed",
        errorMessage: error.message,
      });
      throw error;
    }
  }

  async function connect(kind, walletId) {
    if (!kind) return getActive();
    return kind === "walletconnect" ? connectWalletConnect() : connectInjected(walletId);
  }

  async function restore() {
    if (restorePromise) return restorePromise;
    restorePromise = (async () => {
      inspect();
      const selected = safeParseSelection(storage());
      if (selected?.kind !== "walletconnect" || !walletConnectEnabled || !projectId) return null;
      emit({ status: "restoring", kind: "walletconnect", errorCode: null, errorMessage: null });
      try {
        const provider = await initWalletConnect();
        if (!provider.session) {
          emit({ status: "idle", kind: "walletconnect" });
          return null;
        }
        const account = await selectSessionAccount(provider);
        activeProvider = provider;
        activeKind = "walletconnect";
        attachProviderEvents(provider, activeKind);
        const sessionExpiresAt = scheduleSessionExpiry(provider);
        emit({ status: "connected", kind: activeKind, account, sessionExpiresAt });
        return { kind: activeKind, provider, account };
      } catch (cause) {
        const error = asError(cause);
        if (error instanceof WalletChainRefusedError) {
          emit({ status: "chain_refused", kind: "walletconnect", errorCode: error.code, errorMessage: error.message });
        } else {
          emit({ status: "session_expired", kind: "walletconnect", errorCode: "wallet_session_expired", errorMessage: error.message });
        }
        return null;
      }
    })().finally(() => {
      restorePromise = null;
    });
    return restorePromise;
  }

  async function getActive() {
    if (activeProvider && activeKind) {
      return { kind: activeKind, provider: activeProvider, account: state.account };
    }
    const restored = await restore();
    if (restored) return restored;
    const selected = safeParseSelection(storage());
    if (selected?.kind === "walletconnect" && walletConnectEnabled && projectId) {
      throw new WalletUnavailableError("Your wallet pairing is no longer active. Reconnect your wallet before signing.");
    }
    return connectInjected();
  }

  async function cancelPairing() {
    clearPairingTimer();
    pendingProvider?.signer?.abortPairingAttempt?.();
    await pendingProvider?.signer?.cleanupPendingPairings?.().catch?.(() => undefined);
    rejectPendingPairing?.(new WalletPairingCancelledError());
    pendingProvider = null;
    rejectPendingPairing = null;
    emit({ status: "idle", pairingUri: null, pairingExpiresAt: null, errorCode: null, errorMessage: null });
  }

  async function disconnect() {
    explicitDisconnect = true;
    clearPairingTimer();
    clearSessionTimer();
    try {
      if (activeKind === "walletconnect") await activeProvider?.disconnect?.();
    } finally {
      activeProvider = null;
      activeKind = null;
      selectedInjectedId = null;
      writeSelection(storage(), null);
      explicitDisconnect = false;
      emit({
        status: "idle",
        kind: null,
        account: null,
        pairingUri: null,
        pairingExpiresAt: null,
        sessionExpiresAt: null,
        selectedWalletId: null,
        errorCode: null,
        errorMessage: null,
      });
      inspect();
    }
  }

  async function sendTransaction(transaction) {
    const active = await getActive();
    await assertWalletCanSend(active.provider);
    return active.provider.request({ method: "eth_sendTransaction", params: [transaction] });
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
    inspect,
    connect,
    restore,
    getActive,
    cancelPairing,
    disconnect,
    sendTransaction,
  };
}

const walletProviderController = createWalletProviderController({
  projectId: typeof process !== "undefined" ? process.env.NEXT_PUBLIC_WC_PROJECT_ID?.trim() : "",
  walletConnectEnabled: typeof process !== "undefined"
    ? process.env.NEXT_PUBLIC_WALLETCONNECT_ENABLED === "true"
    : false,
});

export const subscribeWalletProvider = walletProviderController.subscribe;
export const getWalletProviderSnapshot = walletProviderController.getSnapshot;
export const inspectWalletProviders = walletProviderController.inspect;
export const connectWallet = walletProviderController.connect;
export const discoverInjectedWallets = () => walletProviderController.inspect().injectedWallets;
export const restoreWalletProvider = walletProviderController.restore;
export const getActiveWalletProvider = walletProviderController.getActive;
export const cancelWalletPairing = walletProviderController.cancelPairing;
export const disconnectWallet = walletProviderController.disconnect;
export const sendWalletTransaction = walletProviderController.sendTransaction;
