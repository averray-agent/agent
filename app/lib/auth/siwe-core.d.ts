import type { AuthSession } from "./token-store";
import type { Eip1193Provider } from "./wallet-provider";

export interface PreparedSiwe {
  provider: Eip1193Provider;
  wallet: string;
  message: string;
}

export declare function prepareSiwe(input: {
  provider: Eip1193Provider;
  fetcher: typeof fetch;
  nonceUrl: string;
}): Promise<PreparedSiwe>;

export declare const SIWE_SIGN_TIMEOUT_MS: 90000;

export declare class WalletSignTimeoutError extends Error {
  code: "wallet_sign_timeout";
}

export declare class WalletSignCancelledError extends Error {
  code: "wallet_sign_cancelled";
}

export declare function encodePersonalSignMessage(message: string): string;

export declare function completeSiwe(input: {
  prepared: PreparedSiwe;
  fetcher: typeof fetch;
  verifyUrl: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<AuthSession>;
