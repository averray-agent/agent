import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const panel = readFileSync(resolve(here, "../../components/work/AgentAccessPanel.tsx"), "utf8");

test("Agent access UI can rotate a token after confirmation and shows the new secret once", () => {
  assert.match(panel, />\s*Rotate\s*</u);
  assert.match(panel, /Rotate this worker token\?/u);
  assert.match(panel, /\/account\/service-tokens\/\$\{encodeURIComponent\(rotateTarget\.id\)\}\/rotate/u);
  assert.match(panel, /You will not see this secret again/u);
  assert.match(panel, /Copy this token now/u);
  assert.match(panel, /setIssuedToken\(rotated\.token\)/u);
});
