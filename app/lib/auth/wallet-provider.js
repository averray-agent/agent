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

function injectedProvider(currentWindow = browserWindow()) {
  const provider = currentWindow?.ethereum;
  return provider?.request ? provider : null;
}

function safeParseSelection(storage) {
  if (!storage) return null;
  try {
    const value = JSON.parse(storage.getItem(WALLET_PROVIDER_STORAGE_KEY) ?? "null");
    if (value?.version !== 1 || !["injected", "walletconnect"].includes(value.kind)) return null;
    return value;
  } catch {
    return null;
  }
}

function writeSelection(storage, kind, rdns) {
  if (!storage) return;
  if (!kind) {
    storage.removeItem(WALLET_PROVIDER_STORAGE_KEY);
    return;
  }
  storage.setItem(WALLET_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, kind, rdns }));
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
  const announced = new Map();
  let discovering = false;
  let revision = 0;
  let reconnectRevision = null;
  let detach = () => {};
  let activeProvider = null;
  let activeKind = null;
  let pendingProvider = null;
  let rejectPendingPairing = null;
  let restorePromise = null;
  let explicitDisconnect = false;
  let pairingTimer = null;
  let sessionTimer = null;
  let state = {
    availability: "checking",
    status: "idle",
    kind: null,
    account: null,
    pairingUri: null,
    pairingExpiresAt: null,
    sessionExpiresAt: null,
    injectedAvailable: false,
    browserWallets: [],
    missingWallet: false,
    walletConnectAvailable: Boolean(walletConnectEnabled && projectId),
    errorCode: null,
    errorMessage: null,
  };

  function emit(patch) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  }

  function inspect() {
    const win = currentWindow();
    if (!discovering && win?.addEventListener) {
      discovering = true;
      win.addEventListener("eip6963:announceProvider", ({ detail }) => {
        const { info, provider } = detail ?? {};
        if (!info || typeof provider?.request !== "function" ||
            ![info.uuid, info.rdns, info.name].every(value => typeof value === "string" && value.trim()) ||
            announced.has(info.uuid)) return;
        announced.set(info.uuid, {
          provider, uuid: info.uuid, rdns: info.rdns, name: info.name.slice(0, 64),
          icon: typeof info.icon === "string" && info.icon.startsWith("data:image/") ? info.icon : null,
        });
        inspect();
      });
      win.dispatchEvent(new win.Event("eip6963:requestProvider"));
    }
    const browserWallets = Array.from(announced.values(), ({ provider, ...info }) => info);
    const remembered = safeParseSelection(storage())?.rdns;
    const matches = browserWallets.filter(item => item.rdns === remembered);
    const hasInjected = browserWallets.length > 0 || Boolean(injectedProvider(win));
    const hasWalletConnect = Boolean(walletConnectEnabled && projectId);
    emit({
      availability: hasInjected || hasWalletConnect ? "available" : "unavailable",
      injectedAvailable: hasInjected,
      browserWallets,
      missingWallet: Boolean(remembered && matches.length !== 1),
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
    revision++;
    detach();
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
    detach();
    const removals = [];
    detach = () => removals.splice(0).forEach(remove => remove());
    function on(event, callback) {
      const listener = value => { if (provider === activeProvider) callback(value); };
      provider.on?.(event, listener);
      removals.push(() => (provider.removeListener ?? provider.off)?.call(provider, event, listener));
    }
    on("accountsChanged", (accounts) => {
      const account = firstAccount(provider, accounts);
      // Unlocking may publish the requested account before eth_requestAccounts resolves.
      if (reconnectRevision !== revision && account?.toLowerCase() !== state.account?.toLowerCase()) revision++;
      emit({ account });
    });
    if (kind !== "walletconnect") return;
    on("session_delete", () => {
      if (!explicitDisconnect) markWalletSessionExpired();
    });
    on("disconnect", () => {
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

  async function connectInjected(uuid) {
    const { browserWallets, missingWallet } = inspect();
    const rdns = safeParseSelection(storage())?.rdns;
    const selected = uuid !== undefined ? announced.get(uuid)
      : rdns ? Array.from(announced.values()).find(item => item.rdns === rdns)
      : browserWallets.length === 1 ? announced.values().next().value : null;
    if ((uuid === undefined && missingWallet) || (!selected && (announced.size || uuid))) {
      throw new WalletUnavailableError("Choose a browser wallet: sign out, sign in again and pick the wallet to use.");
    }
    const provider = selected?.provider ?? injectedProvider(currentWindow());
    if (!provider) {
      inspect();
      throw new WalletUnavailableError("No browser wallet provider was detected. Install or open a wallet browser and retry.");
    }
    const attempt = ++revision;
    emit({ status: "connecting", kind: "injected", errorCode: null, errorMessage: null });
    if (provider === activeProvider) reconnectRevision = attempt;
    let accounts;
    try {
      accounts = await provider.request({ method: "eth_requestAccounts" });
    } finally {
      if (reconnectRevision === attempt) reconnectRevision = null;
    }
    if (attempt !== revision) throw new WalletPairingCancelledError();
    const account = firstAccount(provider, accounts);
    if (!account) throw new WalletUnavailableError("The browser wallet returned no account. Unlock it and retry.");
    clearSessionTimer();
    activeProvider = provider;
    activeKind = "injected";
    attachProviderEvents(provider, activeKind);
    writeSelection(storage(), activeKind, selected?.rdns);
    emit({ status: "connected", kind: activeKind, account, missingWallet: false, sessionExpiresAt: null });
    return { kind: activeKind, provider, account };
  }

  async function connectWalletConnect() {
    const attempt = ++revision;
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
      if (attempt !== revision) throw new WalletPairingCancelledError();
      pendingProvider = provider;
      const pairingFailure = new Promise((_, reject) => {
        rejectPendingPairing = reject;
      });
      const display = (uri) => {
        if (attempt !== revision || provider !== pendingProvider) return;
        const expiresAt = pairingExpiryFromUri(uri, now);
        clearPairingTimer();
        pairingTimer = schedule(() => {
          provider.signer?.abortPairingAttempt?.();
          rejectPendingPairing?.(new WalletPairingExpiredError());
        }, Math.max(0, expiresAt - now()));
        emit({ status: "pairing", pairingUri: uri, pairingExpiresAt: expiresAt });
      };

      if (!provider.session) {
        provider.on?.("display_uri", display);
        await Promise.race([
          provider.connect({ optionalChains: OPTIONAL_CHAINS }),
          pairingFailure,
        ]).finally(() => provider.removeListener?.("display_uri", display));
        if (attempt !== revision) throw new WalletPairingCancelledError();
      }
      clearPairingTimer();
      rejectPendingPairing = null;
      pendingProvider = null;
      const account = await selectSessionAccount(provider);
      if (attempt !== revision) throw new WalletPairingCancelledError();
      activeProvider = provider;
      activeKind = "walletconnect";
      attachProviderEvents(provider, activeKind);
      writeSelection(storage(), activeKind);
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
      if (attempt !== revision) throw new WalletPairingCancelledError();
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

  async function connect(kind, uuid) {
    if (!kind) return getActive();
    return kind === "walletconnect" ? connectWalletConnect() : connectInjected(uuid);
  }

  async function restore() {
    if (restorePromise) return restorePromise;
    restorePromise = (async () => {
      inspect();
      const selected = safeParseSelection(storage());
      if (selected?.kind !== "walletconnect" || !walletConnectEnabled || !projectId) return null;
      const attempt = revision;
      emit({ status: "restoring", kind: "walletconnect", errorCode: null, errorMessage: null });
      try {
        const provider = await initWalletConnect();
        if (attempt !== revision) return null;
        if (!provider.session) {
          emit({ status: "idle", kind: "walletconnect" });
          return null;
        }
        const account = await selectSessionAccount(provider);
        if (attempt !== revision) return null;
        activeProvider = provider;
        activeKind = "walletconnect";
        attachProviderEvents(provider, activeKind);
        const sessionExpiresAt = scheduleSessionExpiry(provider);
        emit({ status: "connected", kind: activeKind, account, sessionExpiresAt });
        return { kind: activeKind, provider, account };
      } catch (cause) {
        if (attempt !== revision) return null;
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
    revision++;
    clearPairingTimer();
    const pending = pendingProvider;
    pending?.signer?.abortPairingAttempt?.();
    rejectPendingPairing?.(new WalletPairingCancelledError());
    pendingProvider = null;
    rejectPendingPairing = null;
    emit({ status: "idle", pairingUri: null, pairingExpiresAt: null, errorCode: null, errorMessage: null });
    await pending?.signer?.cleanupPendingPairings?.().catch?.(() => undefined);
  }

  async function disconnect() {
    revision++;
    detach();
    explicitDisconnect = true;
    clearPairingTimer();
    clearSessionTimer();
    try {
      if (activeKind === "walletconnect") await activeProvider?.disconnect?.();
    } finally {
      activeProvider = null;
      activeKind = null;
      writeSelection(storage(), null);
      explicitDisconnect = false;
      emit({
        status: "idle",
        kind: null,
        account: null,
        pairingUri: null,
        pairingExpiresAt: null,
        sessionExpiresAt: null,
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
    getRevision: () => revision,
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
export const walletRevision = walletProviderController.getRevision;
export const connectWallet = walletProviderController.connect;
export const restoreWalletProvider = walletProviderController.restore;
export const getActiveWalletProvider = walletProviderController.getActive;
export const cancelWalletPairing = walletProviderController.cancelPairing;
export const disconnectWallet = walletProviderController.disconnect;
export const sendWalletTransaction = walletProviderController.sendTransaction;
