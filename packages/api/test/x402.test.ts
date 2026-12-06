import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { createAllocynClient } from "@allocyn/sdk";
import { SimContract } from "../../sdk/src/core/contract/sim.ts";
import { createApiServer } from "../src/server.ts";
import { loadConfig, ConfigError } from "../src/config.ts";
import { BASE_SEPOLIA, BASE_SEPOLIA_USDC } from "../src/x402.ts";

const ALICE = "0x" + "a1".repeat(20);
const PAY_TO = "0x" + "c3".repeat(20);
const sim = new SimContract();
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
const unb64 = (s: string) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

// A fake facilitator: records calls, answers as told. It never sees a key and signs nothing.
const calls: { path: string; body: any }[] = [];
let verifyAnswer: any = { isValid: true, payer: "0xpayer" };
let settleAnswer: any = { success: true, transaction: "0xabc", network: BASE_SEPOLIA, payer: "0xpayer" };
let facilitatorDown = false;
const fakeFetch = (async (url: string, init: any) => {
  if (facilitatorDown) throw new Error("down");
  const path = new URL(url).pathname.replace(/^\/facilitator/, "");
  calls.push({ path, body: JSON.parse(init.body) });
  const a = path === "/verify" ? verifyAnswer : settleAnswer;
  return new Response(JSON.stringify(a), { status: 200 });
}) as unknown as typeof fetch;

async function start(env: Record<string, string>) {
  const cfg = loadConfig({ NODE_ENV: "test", RATE_LIMIT_MAX: "1000", ...env });
  const mk = (c: "latest" | "final") => createAllocynClient({ gateway: sim, actor: null, readConsistency: c });
  const s = createApiServer({ config: cfg, clients: { latest: await mk("latest"), final: await mk("final") }, x402Fetch: fakeFetch });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}
const ON = { X402_ENABLED: "true", X402_PAY_TO: PAY_TO, X402_FACILITATOR_URL: "http://127.0.0.1:1/facilitator", X402_PRICES: "getJob=1500,waitForJob=2000" };
let server: http.Server; let base: string;
let server2: http.Server; let base2: string;

before(async () => {
  await sim.directWrite(ALICE, "create_job", ["Logo files", "The studio logo as vector files.", ["Delivered as SVG", "Includes a usage guide"]]);
  ({ s: server, url: base } = await start(ON));
  ({ s: server2, url: base2 } = await start({ ...ON, X402_ERC7710: "true" }));
});
after(() => { server.close(); server2.close(); });

const sign = (accepted: any, extra: any = {}) => b64({ x402Version: 2, accepted, payload: { signature: "0xsig" }, ...extra });

test("off by default: no env, no payment, same answers", async () => {
  const cfg = loadConfig({ NODE_ENV: "test" });
  assert.equal(cfg.x402, null);
});

test("config refuses a wrong setup", () => {
  assert.throws(() => loadConfig({ NODE_ENV: "test", X402_ENABLED: "true" }), ConfigError);
  assert.throws(() => loadConfig({ NODE_ENV: "test", ...ON, X402_NETWORK: "eip155:8453" }), /testnet only/);
  assert.throws(() => loadConfig({ NODE_ENV: "test", ...ON, X402_PRICES: "getHealth=1" }), /stays free/);
  assert.throws(() => loadConfig({ NODE_ENV: "test", ...ON, X402_PRICES: "nope=1" }), /unknown route/);
  assert.throws(() => loadConfig({ NODE_ENV: "test", ...ON, X402_PRICES: "getJob=0.5" }), /whole number/);
  assert.throws(() => loadConfig({ NODE_ENV: "production", ...ON, CORS_ORIGINS: "https://a.example", X402_FACILITATOR_URL: "http://x.example" }), /https/);
  assert.throws(() => loadConfig({ NODE_ENV: "test", ...ON, PRIVATE_KEY: "0x1" }), /private keys/);
});

test("by default only the long poll is priced; reads, proofs and stats stay free", () => {
  const c = loadConfig({ NODE_ENV: "test", X402_ENABLED: "true", X402_PAY_TO: PAY_TO });
  assert.deepEqual(c.x402!.prices, { waitForJob: "2000" });
  assert.equal(c.x402!.asset.address, BASE_SEPOLIA_USDC);
  assert.equal(c.x402!.facilitatorUrl, "https://x402.org/facilitator");
});

test("a free route is untouched and never calls the facilitator", async () => {
  calls.length = 0;
  const r = await fetch(`${base}/v1/meta`);
  assert.equal(r.status, 200);
  assert.equal(calls.length, 0);
  assert.match(r.headers.get("cache-control")!, /public/);
});

test("a priced route answers 402 with the price and no data", async () => {
  const r = await fetch(`${base}/v1/jobs/job-1`);
  assert.equal(r.status, 402);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const hdr = unb64(r.headers.get("payment-required")!);
  const body = await r.json();
  assert.deepEqual(hdr, body);
  assert.equal(body.x402Version, 2);
  assert.equal(body.accepts.length, 1);
  const a = body.accepts[0];
  assert.deepEqual([a.scheme, a.network, a.amount, a.asset, a.payTo], ["exact", BASE_SEPOLIA, "1500", BASE_SEPOLIA_USDC, PAY_TO]);
  assert.deepEqual(a.extra, { name: "USDC", version: "2" });
  assert.equal(JSON.stringify(body).includes("Logo files"), false);
});

test("erc7710 is announced as a second option only when enabled", async () => {
  const r = await fetch(`${base2}/v1/jobs/job-1`);
  const body = await r.json();
  assert.equal(body.accepts.length, 2);
  assert.equal(body.accepts[1].extra.assetTransferMethod, "erc7710");
});

test("a valid payment: verify, answer, then settle; PAYMENT-RESPONSE is returned", async () => {
  calls.length = 0; verifyAnswer = { isValid: true }; settleAnswer = { success: true, transaction: "0xabc", network: BASE_SEPOLIA, payer: "0xpayer" };
  const chal = await (await fetch(`${base}/v1/jobs/job-1`)).json();
  const r = await fetch(`${base}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": sign(chal.accepts[0]) } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).data.title, "Logo files");
  assert.deepEqual(calls.map((c) => c.path), ["/verify", "/settle"]);
  assert.equal(calls[0]!.body.x402Version, 2);
  assert.equal(calls[0]!.body.paymentRequirements.amount, "1500");
  assert.deepEqual(unb64(r.headers.get("payment-response")!), { success: true, transaction: "0xabc", network: BASE_SEPOLIA, payer: "0xpayer" });
  assert.equal(r.headers.get("cache-control"), "private, no-store");
  assert.equal(r.headers.get("etag") !== null, true);
});

test("a paid answer is never served as 304", async () => {
  const chal = await (await fetch(`${base}/v1/jobs/job-1`)).json();
  const first = await fetch(`${base}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": sign(chal.accepts[0]) } });
  const r = await fetch(`${base}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": sign(chal.accepts[0]), "If-None-Match": first.headers.get("etag")! } });
  assert.equal(r.status, 200);
});

test("an invalid payment gets 402, no data and no settle", async () => {
  calls.length = 0; verifyAnswer = { isValid: false, invalidReason: "insufficient_funds" };
  const chal = await (await fetch(`${base}/v1/jobs/job-1`)).json();
  const r = await fetch(`${base}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": sign(chal.accepts[0]) } });
  assert.equal(r.status, 402);
  assert.match((await r.json()).error, /insufficient_funds/);
  assert.deepEqual(calls.map((c) => c.path), ["/verify"]);
  verifyAnswer = { isValid: true };
});

test("a payment for another amount, address or network never reaches the facilitator", async () => {
  calls.length = 0;
  const chal = await (await fetch(`${base}/v1/jobs/job-1`)).json();
  for (const bad of [{ amount: "1" }, { payTo: "0x" + "d4".repeat(20) }, { network: "eip155:8453" }, { asset: "0x" + "e5".repeat(20) }, { extra: { assetTransferMethod: "erc7710" } }]) {
    const r = await fetch(`${base}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": sign({ ...chal.accepts[0], ...bad }) } });
    assert.equal(r.status, 402, JSON.stringify(bad));
  }
  const r = await fetch(`${base}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": "not base64 json!!" } });
  assert.equal(r.status, 402);
  const r1 = await fetch(`${base}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": b64({ x402Version: 1, accepted: chal.accepts[0] }) } });
  assert.equal(r1.status, 402);
  assert.equal(calls.length, 0);
});

test("erc7710 payments are matched to their own option", async () => {
  calls.length = 0;
  const chal = await (await fetch(`${base2}/v1/jobs/job-1`)).json();
  const r = await fetch(`${base2}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": sign(chal.accepts[1]) } });
  assert.equal(r.status, 200);
  assert.equal(calls[0]!.body.paymentRequirements.extra.assetTransferMethod, "erc7710");
});

test("an error answer is never charged", async () => {
  calls.length = 0; verifyAnswer = { isValid: true };
  const chal = await (await fetch(`${base}/v1/jobs/job-1`)).json();
  const r = await fetch(`${base}/v1/jobs/job-99`, { headers: { "PAYMENT-SIGNATURE": sign(chal.accepts[0]) } });
  assert.equal(r.status, 404);
  assert.deepEqual(calls.map((c) => c.path), ["/verify"]); // verified, but never settled: the caller pays nothing for an error
});

test("when settling fails the caller gets 402 and no data", async () => {
  verifyAnswer = { isValid: true }; settleAnswer = { success: false, errorReason: "nonce_used" };
  const chal = await (await fetch(`${base}/v1/jobs/job-1`)).json();
  const r = await fetch(`${base}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": sign(chal.accepts[0]) } });
  assert.equal(r.status, 402);
  const text = await r.text();
  assert.match(text, /nonce_used/);
  assert.equal(text.includes("Logo files"), false);
  assert.equal(unb64(r.headers.get("payment-response")!).success, false);
  settleAnswer = { success: true, transaction: "0xabc", network: BASE_SEPOLIA };
});

test("facilitator down: 503, nothing is served and nothing charged", async () => {
  facilitatorDown = true;
  const chal = await (await fetch(`${base}/v1/jobs/job-1`)).json();
  const r = await fetch(`${base}/v1/jobs/job-1`, { headers: { "PAYMENT-SIGNATURE": sign(chal.accepts[0]) } });
  facilitatorDown = false;
  assert.equal(r.status, 503);
  assert.equal((await r.text()).includes("Logo files"), false);
});

test("HEAD on a priced route never pays", async () => {
  calls.length = 0;
  const chal = await (await fetch(`${base}/v1/jobs/job-1`)).json();
  const r = await fetch(`${base}/v1/jobs/job-1`, { method: "HEAD", headers: { "PAYMENT-SIGNATURE": sign(chal.accepts[0]) } });
  assert.equal(r.status, 402);
  assert.equal(calls.length, 0);
});

test("MCP cannot carry a payment: priced tools say so, free tools still answer", async () => {
  const call = async (name: string, args: object) => (await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json();
  const wait = (await call("wait_for_job", { jobId: "job-1" })).result;
  assert.equal(wait.isError, true);
  assert.equal(wait.structuredContent.error.code, "PAYMENT_REQUIRED");
  assert.match(wait.structuredContent.error.message, /Poll get_job instead \(free\)/);
  assert.equal((await call("get_job", { jobId: "job-1" })).result.structuredContent.error.code, "PAYMENT_REQUIRED"); // priced here through X402_PRICES
  assert.equal((await call("get_job_proof", { jobId: "job-1" })).result.isError, false);
  assert.equal((await fetch(`${base}/verify/job-1`)).status, 200);
});

test("a proof is never priced by default, so checking a result is always free", () => {
  const c = loadConfig({ NODE_ENV: "test", X402_ENABLED: "true", X402_PAY_TO: PAY_TO });
  for (const op of ["getJobProof", "getJobBadge", "getJob", "listJobReceipts", "getReceipt", "prepareAction", "getStats"]) assert.equal(c.x402!.prices[op], undefined, op);
});

test("/v1/meta shows the price before anyone calls: null when off, the routes when on", async () => {
  const on = (await (await fetch(`${base}/v1/meta`)).json()).data.payments;
  assert.equal(on.protocol, "x402"); assert.equal(on.network, BASE_SEPOLIA); assert.equal(on.payTo, PAY_TO); assert.equal(on.erc7710, false);
  const w = on.routes.find((r: any) => r.operationId === "waitForJob");
  assert.deepEqual([w.method, w.path, w.amount], ["GET", "/v1/jobs/{jobId}/wait", "2000"]);
  assert.match(w.freeAlternative, /free/);
  const { s, url } = await start({});
  try { assert.equal((await (await fetch(`${url}/v1/meta`)).json()).data.payments, null); } finally { s.close(); }
});

test("the long poll route answers 402 without paying and costs nothing on an unknown job", async () => {
  calls.length = 0;
  const r = await fetch(`${base}/v1/jobs/job-1/wait`);
  assert.equal(r.status, 402);
  assert.equal((await r.json()).accepts[0].amount, "2000");
  assert.equal(calls.length, 0);
});

test("OpenAPI documents the 402 only on priced routes", async () => {
  const spec = await (await fetch(`${base}/openapi.json`)).json();
  assert.ok(spec.paths["/v1/jobs/{jobId}"].get.responses["402"]);
  assert.equal(spec.paths["/v1/meta"].get.responses["402"], undefined);
});

test("CORS exposes the payment headers and allows PAYMENT-SIGNATURE only when on", async () => {
  const r = await fetch(`${base}/v1/jobs/job-1`, { method: "OPTIONS", headers: { Origin: "http://x.example" } });
  assert.match(r.headers.get("access-control-allow-headers")!, /PAYMENT-SIGNATURE/);
  const e = await fetch(`${base}/v1/jobs/job-1`, { headers: { Origin: "http://x.example" } });
  assert.match(e.headers.get("access-control-expose-headers")!, /PAYMENT-REQUIRED/);
});
