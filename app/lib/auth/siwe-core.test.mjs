import assert from "node:assert/strict";
import test from "node:test";
import { getBytes, hexlify, toUtf8Bytes, verifyMessage, Wallet } from "ethers";

import {
  completeSiwe,
  encodePersonalSignMessage,
  WalletSignCancelledError,
  WalletSignTimeoutError,
} from "./siwe-core.js";

const MESSAGE = "app.averray.com wants you to sign in with your Ethereum account:\n0x1111111111111111111111111111111111111111";
const WALLET = "0x1111111111111111111111111111111111111111";

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

test("personal_sign uses a hex-encoded SIWE message and still verifies the original text", async () => {
  const signer = Wallet.createRandom();
  const requests = [];
  const provider = {
    async request(args) {
      requests.push(args);
      if (args.method === "personal_sign") {
        const [payload] = args.params;
        assert.equal(payload, encodePersonalSignMessage(MESSAGE));
        assert.match(payload, /^0x[0-9a-f]+$/u);
        // Spec-compliant wallets hex-decode before EIP-191 hashing.
        return signer.signMessage(getBytes(payload));
      }
      throw new Error(args.method);
    },
  };

  const session = await completeSiwe({
    prepared: { provider, wallet: signer.address, message: MESSAGE },
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.message, MESSAGE);
      assert.equal(verifyMessage(body.message, body.signature), signer.address);
      return jsonResponse(200, {
        token: "jwt",
        wallet: signer.address,
        expiresAt: "2099-01-01T00:00:00.000Z",
        roles: [],
      });
    },
    verifyUrl: "https://api.test/auth/verify",
    timeoutMs: 1_000,
  });

  assert.equal(session.token, "jwt");
  assert.equal(requests[0].params[1], signer.address);
  assert.equal(hexlify(toUtf8Bytes(MESSAGE)), encodePersonalSignMessage(MESSAGE));
});

test("a wallet that never answers personal_sign times out and leaves verify uncalled", async () => {
  let verifyCalls = 0;
  await assert.rejects(
    completeSiwe({
      prepared: {
        provider: { request: () => new Promise(() => undefined) },
        wallet: WALLET,
        message: MESSAGE,
      },
      fetcher: async () => {
        verifyCalls += 1;
        return jsonResponse(200, {});
      },
      verifyUrl: "https://api.test/auth/verify",
      timeoutMs: 20,
    }),
    WalletSignTimeoutError,
  );
  assert.equal(verifyCalls, 0);
});

test("cancelling while waiting for a signature skips verify and ignores a late wallet response", async () => {
  const controller = new AbortController();
  let resolveSign;
  let verifyCalls = 0;
  const pending = completeSiwe({
    prepared: {
      provider: {
        request: () => new Promise((resolve) => {
          resolveSign = resolve;
        }),
      },
      wallet: WALLET,
      message: MESSAGE,
    },
    fetcher: async () => {
      verifyCalls += 1;
      return jsonResponse(200, { token: "jwt", expiresAt: "2099-01-01T00:00:00.000Z" });
    },
    verifyUrl: "https://api.test/auth/verify",
    timeoutMs: 5_000,
    signal: controller.signal,
  });

  controller.abort();
  await assert.rejects(pending, WalletSignCancelledError);
  resolveSign("0xlate");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(verifyCalls, 0);
});
