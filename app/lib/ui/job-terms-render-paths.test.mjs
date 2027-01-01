import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import * as work from "../work/human-work.js";
import * as readiness from "../work/claim-readiness.js";
import { flattenMarkdownLead } from "./markdown-lead.js";

const root = new URL("../../", import.meta.url);
const require = createRequire(new URL("../../package.json", import.meta.url));
const read = (path) => readFileSync(new URL(path, root), "utf8");
function load(path, modules = {}, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(read(path), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022
  } }).outputText;
  vm.runInNewContext(code, { ...globals, exports, require: (name) => modules[name] ?? require(name), console });
  return exports;
}
const { IssueMarkdown } = load("components/runs/IssueMarkdown.tsx", {
  "react-markdown": { default: ReactMarkdown }, "remark-gfm": { default: remarkGfm },
  "@/lib/utils/cn": { cn: (...parts) => parts.filter(Boolean).join(" ") },
  "@/lib/ui/markdown-lead.js": { flattenMarkdownLead }
});
const description = "### Problem\n\n**Preserve** the issue terms.\n\n- [ ] Add tests\n\n| Path | Result |\n| --- | --- |\n| first | passing |\n\n<script>unsafe()</script>";
const job = { id: "pr-techgendm-openfield-2", title: "Fixture: preserve terms", description, verifierMode: "github_pr",
  agentInstructions: ["**Read** the issue"], acceptanceCriteria: ["- [x] Tests pass"], claimable: true };
const box = ({ children }) => React.createElement("div", null, children);

function detail(authenticated, overrides = {}, globals = {}) {
  const hooks = { useHumanWorkJobs: () => ({ data: { jobs: [job] } }), useJobDefinition: () => ({ data: job }),
    ...Object.fromEntries(["useJobPreflight", "useJobEligibility", "useJobNetReward", "useBoundedApi"].map((key) => [key, () => ({ data: {} })])) };
  return load("components/work/WorkJobDetail.tsx", {
    "@/components/runs/IssueMarkdown": { IssueMarkdown },
    "lucide-react": Object.fromEntries(["ArrowLeft", "Check", "CheckCircle2", "Copy", "ExternalLink"].map((key) => [key, () => null])),
    "@/components/ui/button": { Button: box }, "@/components/ui/card": { Card: box, CardContent: box },
    "@/components/ui/skeleton": { Skeleton: box }, "@/components/ui/toast": { toast: {} },
    "@/lib/api/hooks": hooks, "@/lib/api/client": {}, "@/lib/api/claim-job": {},
    "@/lib/auth/use-auth": { useAuth: () => ({ authenticated }) },
    "@/lib/auth/use-wallet-provider": { useWalletProvider: () => "available" },
    "@/lib/work/claim-readiness.js": readiness, "@/lib/ui/app-performance.js": {},
    "@/components/auth/WalletSignInFlow": { WalletSignInFlow: () => null },
    "@/lib/work/human-work.js": work, "./ClaimHonestyPanel": { ClaimHonestyPanel: () => null },
    "./SchemaPreview": { SchemaPreview: () => null }, "./types": load("components/work/types.ts"),
    ...overrides
  }, globals).WorkJobDetail;
}

test("job lead is rendered then flattened in static HTML, signed-out and signed-in detail paths", () => {
  for (const authenticated of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(detail(authenticated), { jobId: job.id }));
    const lead = html.match(/<div[^>]*data-job-lead="true"[^>]*>([\s\S]*?)<\/div>/u)?.[1];
    assert.ok(lead, "actual WorkJobDetail uses the shared lead renderer");
    assert.match(lead, /Problem Preserve the issue terms\. Add tests/u);
    assert.doesNotMatch(lead, /###|\*\*|- \[ \]|<h\d|<strong|<table|unsafe/u);
    assert.match(html, /aria-label="Full task description"/u);
    assert.match(html, /<strong[^>]*>Preserve<\/strong>/u);
    assert.match(html, /<table/u);
    assert.match(html, /type="checkbox"/u);
    assert.doesNotMatch(html, /<script|unsafe\(\)/u);
  }
});

test("truthy HTML-only description uses fallback copy when the rendered lead is empty", () => {
  for (const body of ["<div>hidden HTML-only block</div>", "<script>unsafe()</script>", "![only image](https://example.test/image.png)"]) {
    const html = renderToStaticMarkup(React.createElement(IssueMarkdown, { lead: true }, body));
    assert.match(html, /Open the task to read the exact success criteria\./u);
    assert.doesNotMatch(html, /hidden|unsafe|<script/u);
  }
});

test("client-navigation summaries reuse the same GFM lead and keep full terms separate", () => {
  const first = renderToStaticMarkup(React.createElement(IssueMarkdown, { lead: true }, description));
  const next = renderToStaticMarkup(React.createElement(IssueMarkdown, { lead: true }, "## Next\n\n~~old~~ **new**"));
  assert.doesNotMatch(first + next, /###|\*\*|~~|- \[ \]/u);
  assert.match(next, /Next old new/u);
  assert.match(read("components/work/WorkJobList.tsx"), /<IssueMarkdown lead[^>]*>[\s\S]*?job.successCriteria \|\| job.summary/u);
  assert.match(read("components/work/WorkJobDetail.tsx"), /<IssueMarkdown>\{item\}<\/IssueMarkdown>/u);
});

test("claimed session JobNotes renders instruction and success-criteria GFM without raw HTML", () => {
  const { WorkSessionWorkspace } = load("components/work/WorkSessionWorkspace.tsx", {
    "@/components/runs/IssueMarkdown": { IssueMarkdown },
    "lucide-react": { ArrowLeft: () => null, Clock3: () => null },
    "@/components/ui/badge": { Badge: box },
    "@/components/ui/card": { Card: box, CardContent: box },
    "@/components/ui/skeleton": { Skeleton: box },
    "@/lib/api/hooks": {
      useSession: () => ({ data: { sessionId: "claimed", jobId: job.id, status: "claimed" } }),
      useJobDefinition: () => ({ data: { ...job, agentInstructions: [description] } }),
      useBoundedApi: () => ({ data: {} })
    },
    "@/lib/api/client": {}, "@/lib/auth/use-auth": { useAuth: () => ({ authenticated: true }) },
    "@/components/auth/WalletSignInFlow": { WalletSignInFlow: () => null },
    "@/lib/work/human-work.js": work,
    "./SchemaGuidedEditor": { SchemaGuidedEditor: () => null },
    "./VerificationWatchPanel": { VerificationWatchPanel: () => null },
    "./types": load("components/work/types.ts")
  });
  const html = renderToStaticMarkup(React.createElement(WorkSessionWorkspace, { sessionId: "claimed" }));
  assert.match(html, /<strong[^>]*>Preserve<\/strong>/u);
  assert.match(html, /<table/u);
  assert.match(html, /type="checkbox"[^>]*checked/u);
  assert.doesNotMatch(html, /\*\*Preserve\*\*|- \[x\]|<script|unsafe\(\)/u);
});

test("built static export and pretty-job route use the shared detail shell without raw Markdown", {
  skip: process.env.ASSERT_APP_EXPORT !== "1" ? "run after build:frontend with ASSERT_APP_EXPORT=1" : false
}, () => {
  const html = read("out/work/job/index.html");
  assert.match(html, /<!DOCTYPE html>/iu);
  assert.doesNotMatch(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ""), /### Problem|\*\*Preserve\*\*|- \[ \]/u);
  const caddy = readFileSync(new URL("../../../deploy/Caddyfile.averray", import.meta.url), "utf8");
  assert.match(caddy, /work\/job/u);
  assert.match(read("app/(worker)/work/job/page.tsx"), /<WorkJobDetail jobId=\{jobId\}/u);
});

const due = "2027-01-02T06:00:00.000Z";
const reason = "catalogue_newcomer_budget_exhausted";
const pool = { eligible: false, reason, retryAfter: due };
const daily = { ...pool, reason: "daily_exposure_budget_reached", retryAfter: "2027-01-02T07:00:00Z" };
const panel = load("components/work/ClaimHonestyPanel.tsx", {
  "@/components/ui/badge": { Badge: box }, "@/components/ui/card": { Card: box, CardContent: box },
  "@/lib/format": { formatAmount: String }
});

test("budget refusals render local time with zone then UTC, selecting the later release", () => {
  for (const [fields, expected] of [
    [{ catalogueDailyBudget: pool }, due], [{ dailyExposure: daily }, daily.retryAfter],
    [{ catalogueDailyBudget: pool, dailyExposure: daily }, daily.retryAfter],
    [{ catalogueDailyBudget: pool, dailyExposure: { ...daily, retryAfter: "2027-01-01T23:00:00Z" } }, due]
  ]) {
    const html = renderToStaticMarkup(React.createElement(detail(true, {
      "./ClaimHonestyPanel": panel, "@/lib/api/hooks": {
        useHumanWorkJobs: () => ({ data: { jobs: [job] } }), useJobDefinition: () => ({ data: job }),
        useJobPreflight: () => ({ data: { eligible: false, reason, ...fields } }),
        useJobEligibility: () => ({}), useJobNetReward: () => ({}), useBoundedApi: () => ({})
      }
    }), { jobId: job.id }));
    const local = new Date(expected).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
    assert.ok(html.includes(`You can try again from ${local} (${expected.slice(0, 19).replace("T", " ")} UTC)`));
  }
});

test("personhood share copy from preflight is visible on the claim panel", () => {
  const html = renderToStaticMarkup(React.createElement(detail(true, {
    "./ClaimHonestyPanel": panel, "@/lib/api/hooks": {
      useHumanWorkJobs: () => ({ data: { jobs: [job] } }), useJobDefinition: () => ({ data: job }),
      useJobPreflight: () => ({ data: {
        eligible: true,
        catalogueDailyBudget: {
          personhoodShare: {
            message: "This wallet is on the anonymous newcomer share. Lite or Full personhood is optional and never required to claim."
          }
        }
      } }),
      useJobEligibility: () => ({}), useJobNetReward: () => ({}), useBoundedApi: () => ({})
    }
  }), { jobId: job.id }));
  assert.match(html, /anonymous newcomer share/u);
  assert.match(html, /optional and never required to claim/u);
});

test("only missing budget estimates get a fallback and prose never schedules a retry", () => {
  const retry = (retryAfter, error = reason) => work.claimRetry({ error: { body: { error, details: { retryAfter } } } });
  for (const value of [null, undefined]) {
    assert.equal(retry(value).message, "No retry time available");
    assert.equal(retry(value).at, null);
    assert.equal(retry(value, "other"), null);
  }
  for (const value of ["when confirmed", "2027-01-02", "2027-01-02T06:00:00", "2027-13-01T00:00:00Z"]) {
    assert.equal(retry(value), null);
  }
});

const unclassifiedErrors = [
  { status: 502, body: "<html>Bad Gateway</html>" },
  { status: 409, body: { message: "x" } }
];

test("errors without a known budget reason have no retry state", () => {
  for (const error of unclassifiedErrors) assert.equal(work.claimRetry({ error }), null);
});

test("409 holds Claim through refresh, stale cooldown, later release and identity changes", async (t) => {
  const dom = new JSDOM("<main></main>");
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.querySelector("main"));
  t.after(() => {
    act(() => root.unmount());
    dom.window.close();
    for (const key of ["document", "window", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  });
  let now = Date.parse(due) - 15000, tick, success, claims = 0, identity = 1;
  let failure = { status: 409, body: { error: reason, details: pool } };
  const reads = [0, 0, 0];
  const query = (i) => ({ data: { eligible: true }, mutate: () => { reads[i]++; } });
  const preflight = query(0);
  const Detail = detail(true, {
    "@/components/ui/button": { Button: ({ children, onClick, disabled }) => React.createElement("button", { onClick, disabled }, children) },
    "@/lib/auth/use-auth": { useAuth: () => ({ authenticated: true, wallet: identity }) },
    "@/lib/api/hooks": {
      useHumanWorkJobs: () => ({ data: { jobs: [job] } }), useJobDefinition: () => ({ data: job }),
      useJobPreflight: (_, cb) => { success = cb; return preflight; },
      useJobEligibility: () => query(1), useJobNetReward: () => query(2), useBoundedApi: () => ({ data: {} })
    },
    "@/lib/api/client": { extractApiErrorMessage: () => "Refused" },
    "@/lib/api/claim-job": { runClaimJob: async () => { claims++; throw failure; } },
    "@/lib/ui/app-performance.js": { markAppMilestone() {} }, "./ClaimHonestyPanel": panel
  }, { Date: { now: () => now }, window: { setInterval(fn, ms) { assert.equal(ms, 15000); tick = fn; }, clearInterval() {} } });
  const render = (id = job.id) => act(() => root.render(React.createElement(Detail, { jobId: id })));
  const advance = (seconds) => act(() => { now += seconds * 1000; tick(); });
  const button = () => [...document.querySelectorAll("button")].find(b => b.textContent.includes("Claim this job"));
  await render();
  await act(async () => button().click());
  assert.match(document.body.textContent, /Refused You can try again from .*06:00:00 UTC/);
  assert.deepEqual(reads, [0, 0, 0]);
  await advance(15);
  assert.deepEqual(reads, [1, 1, 1]);
  assert.ok(button().disabled);
  assert.match(document.body.textContent, /06:00:00 UTC/);
  preflight.data = { eligible: false, reason, catalogueDailyBudget: pool };
  await act(() => success(preflight.data));
  await advance(45);
  assert.deepEqual(reads, [1, 1, 1]);
  assert.ok(button().disabled);
  await advance(15);
  assert.deepEqual(reads, [2, 2, 2]);
  preflight.data = { eligible: false, reason, dailyExposure: daily };
  await render();
  assert.match(document.body.textContent, /07:00:00 UTC/);
  await advance(3540);
  assert.deepEqual(reads, [3, 3, 3]);
  preflight.data = { eligible: true };
  await render();
  assert.equal(button().disabled, false);
  assert.equal(claims, 1);
  await act(async () => button().click());
  await act(() => success(preflight.data));
  assert.doesNotMatch(document.body.textContent, /Refused/);
  await act(async () => button().click());
  identity++;
  await render();
  assert.doesNotMatch(document.body.textContent, /Refused/);
  await act(async () => button().click());
  await render("different");
  await render();
  assert.doesNotMatch(document.body.textContent, /Refused/);
  for (const error of unclassifiedErrors) {
    failure = error;
    const before = claims;
    await act(async () => button().click());
    assert.equal(claims, before + 1);
    assert.match(document.body.textContent, /Refused/);
    assert.doesNotMatch(document.body.textContent, /No retry time available/);
    assert.equal(button().disabled, false);
  }
});
