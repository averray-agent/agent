import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const pageUrl = new URL("../../app/verify/page.tsx", import.meta.url);
const aliasUrl = new URL("../../app/receipts/verify/page.tsx", import.meta.url);
const componentUrl = new URL("../../components/verify/PublicReceiptVerifier.tsx", import.meta.url);
const chainUrl = new URL("./chain-payout.js", import.meta.url);
const smoldotUrl = new URL("./papi-smoldot-payout.js", import.meta.url);
const landingUrl = new URL("../../components/shell/RootEntry.tsx", import.meta.url);

test("public verify routes stay unauthenticated and lazy-load smoldot", async () => {
  const [page, alias, component, chain, smoldot, landing] = await Promise.all([
    readFile(pageUrl, "utf8"),
    readFile(aliasUrl, "utf8"),
    readFile(componentUrl, "utf8"),
    readFile(chainUrl, "utf8"),
    readFile(smoldotUrl, "utf8"),
    readFile(landingUrl, "utf8"),
  ]);

  assert.match(page, /PublicReceiptVerifier/u);
  assert.match(alias, /PublicReceiptVerifier/u);
  assert.doesNotMatch(page, /AuthedGuard/u);
  assert.match(component, /verifyPublicReceipt/u);
  assert.match(component, /Chain source/u);
  assert.match(chain, /import\("\.\/papi-smoldot-payout\.js"\)/u);
  assert.match(smoldot, /polkadot-api\/sm-provider/u);
  assert.match(smoldot, /polkadot-api\/chains\/polkadot_asset_hub/u);
  assert.match(landing, /href="\/verify"/u);
});
