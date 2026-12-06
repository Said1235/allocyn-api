import { ROUTES } from "./routes.ts";
import type { Route } from "./routes.ts";
import { ApiError } from "./http.ts";

/**
 * x402 pilot (v2): charge a few routes in test USDC on Base Sepolia. Off by default.
 *
 * What this module does: announce a price (HTTP 402), ask a facilitator whether a payment someone signed is valid,
 * and ask it to settle that payment after the answer is ready. What it never does: hold a key, sign anything,
 * sign receipts, or touch the Allocyn contract. The only address involved is the public `payTo` address that receives funds.
 * The pilot is testnet only: any other network is refused at startup.
 */

export const X402_VERSION = 2;
export const BASE_SEPOLIA = "eip155:84532";
/** Circle's test USDC on Base Sepolia. */
export const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const DEFAULT_FACILITATOR = "https://x402.org/facilitator";
/**
 * Atomic units of USDC (6 decimals): 2000 = 0.002 USDC.
 * The one route priced by default is the long poll: it holds a server slot open for up to 25 seconds while it re-reads the
 * chain. The free alternative is to poll `GET /v1/jobs/{id}` (or the `get_job` tool) yourself. Everything that proves a
 * result (reads, proof packs, badges, verify pages) stays free, so paying never buys a better answer, only a held-open one.
 */
export const DEFAULT_PRICES: Record<string, string> = { waitForJob: "2000" };
/** These stay free: they are how a caller finds out what the API is, and what a badge shows. */
const NEVER_PRICED = new Set(["getHealth", "getMeta", "getLimits", "getJobBadge"]);
const MAX_HEADER = 16 * 1024;
const FACILITATOR_TIMEOUT_MS = 10_000;

export interface X402Config {
  network: typeof BASE_SEPOLIA;
  payTo: string;
  facilitatorUrl: string;
  asset: { address: string; name: string; version: string };
  /** operationId -> price in atomic units. */
  prices: Record<string, string>;
  /** Also announce the `erc7710` transfer method (MetaMask delegated payments, a draft standard). */
  erc7710: boolean;
  maxTimeoutSeconds: number;
}

export class X402ConfigError extends Error {}

/** Reads X402_* variables. Returns null (feature off) unless X402_ENABLED=true. Nothing here is a secret. */
export function parseX402(env: Record<string, string | undefined>, nodeEnv: string): X402Config | null {
  if (env.X402_ENABLED !== "true") return null;
  const payTo = env.X402_PAY_TO?.trim() ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) throw new X402ConfigError("X402_ENABLED=true needs X402_PAY_TO: the public 0x address that receives payments (40 hex characters). It is an address, never a key.");
  const network = env.X402_NETWORK?.trim() || BASE_SEPOLIA;
  if (network !== BASE_SEPOLIA) throw new X402ConfigError(`X402_NETWORK must be ${BASE_SEPOLIA} (Base Sepolia). This pilot is testnet only.`);
  const fac = (env.X402_FACILITATOR_URL?.trim() || DEFAULT_FACILITATOR).replace(/\/+$/, "");
  let fu: URL; try { fu = new URL(fac); } catch { throw new X402ConfigError("X402_FACILITATOR_URL must be an absolute URL."); }
  if (fu.protocol !== "https:" && !(nodeEnv !== "production" && (fu.hostname === "localhost" || fu.hostname === "127.0.0.1"))) throw new X402ConfigError("X402_FACILITATOR_URL must use https.");
  if (fu.username || fu.password || fu.search || fu.hash) throw new X402ConfigError("X402_FACILITATOR_URL must not carry credentials or a query.");
  const asset = env.X402_ASSET?.trim() || BASE_SEPOLIA_USDC;
  if (!/^0x[0-9a-fA-F]{40}$/.test(asset)) throw new X402ConfigError("X402_ASSET must be a token address.");

  let prices = { ...DEFAULT_PRICES };
  const raw = env.X402_PRICES?.trim();
  if (raw) {
    prices = {};
    for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
      const [op, amount, ...rest] = part.split("=").map((s) => s.trim());
      if (!op || amount === undefined || rest.length) throw new X402ConfigError(`X402_PRICES entry "${part}" must look like getStats=1000.`);
      if (!ROUTES.some((r) => r.operationId === op)) throw new X402ConfigError(`X402_PRICES names an unknown route: ${op}.`);
      if (NEVER_PRICED.has(op)) throw new X402ConfigError(`${op} stays free and cannot be priced.`);
      if (!/^[1-9][0-9]{0,8}$/.test(amount)) throw new X402ConfigError(`X402_PRICES: the price of ${op} must be a whole number of atomic USDC units (1000 = 0.001 USDC), at most 999999999.`);
      prices[op] = amount;
    }
  }
  if (Object.keys(prices).length === 0) throw new X402ConfigError("X402_PRICES leaves no route priced.");
  return {
    network: BASE_SEPOLIA, payTo, facilitatorUrl: fac,
    asset: { address: asset, name: env.X402_ASSET_NAME?.trim() || "USDC", version: env.X402_ASSET_VERSION?.trim() || "2" },
    prices, erc7710: env.X402_ERC7710 === "true", maxTimeoutSeconds: 60,
  };
}

export interface Requirement {
  scheme: "exact"; network: string; amount: string; asset: string; payTo: string; maxTimeoutSeconds: number; extra: Record<string, string>;
}
export interface Challenge { status: number; headers: Record<string, string>; body: string }
export type GateResult =
  | { kind: "free" }
  | { kind: "challenge"; challenge: Challenge }
  | { kind: "paid"; requirement: Requirement; payload: Record<string, unknown>; resource: string };
export type SettleResult = { ok: true; headers: Record<string, string> } | { ok: false; challenge: Challenge };

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");
const same = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const short = (v: unknown): string => (typeof v === "string" ? v.replace(/[^\x20-\x7e]/g, "").slice(0, 120) : "");

export interface X402Deps { fetch?: typeof fetch; apiBaseUrl: string }

export function createX402(cfg: X402Config, deps: X402Deps) {
  const doFetch = deps.fetch ?? fetch;

  function requirementsFor(route: Route): Requirement[] | null {
    const amount = cfg.prices[route.operationId];
    if (!amount) return null;
    const base = { scheme: "exact" as const, network: cfg.network, amount, asset: cfg.asset.address, payTo: cfg.payTo, maxTimeoutSeconds: cfg.maxTimeoutSeconds };
    const list: Requirement[] = [{ ...base, extra: { name: cfg.asset.name, version: cfg.asset.version } }];
    if (cfg.erc7710) list.push({ ...base, extra: { assetTransferMethod: "erc7710" } });
    return list;
  }

  const challenge = (route: Route, resource: string, error: string, accepts: Requirement[]): Challenge => {
    const doc = { x402Version: X402_VERSION, error, resource: { url: resource, description: route.summary, mimeType: "application/json" }, accepts };
    return { status: 402, headers: { "Content-Type": "application/json; charset=utf-8", "PAYMENT-REQUIRED": b64(doc), "Cache-Control": "no-store" }, body: JSON.stringify(doc) };
  };

  async function call(path: "/verify" | "/settle", body: unknown): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await doFetch(cfg.facilitatorUrl + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS) });
    } catch {
      throw new ApiError(503, "UPSTREAM_UNAVAILABLE", "The payment facilitator did not answer. Nothing was charged. Try again.", { retryable: true });
    }
    let json: unknown;
    try { json = JSON.parse((await res.text()).slice(0, 65536)); } catch { json = null; }
    if (!res.ok && !(typeof json === "object" && json !== null && ("isValid" in json || "success" in json))) {
      throw new ApiError(503, "UPSTREAM_UNAVAILABLE", "The payment facilitator is unavailable. Nothing was charged. Try again.", { retryable: true });
    }
    if (typeof json !== "object" || json === null || Array.isArray(json)) throw new ApiError(503, "UPSTREAM_UNAVAILABLE", "The payment facilitator sent an answer this API cannot read. Nothing was charged.", { retryable: true });
    return json as Record<string, unknown>;
  }

  /** What discovery shows (in `/v1/meta`): enough for an agent to know the price before calling. */
  function info(): Record<string, unknown> {
    return {
      protocol: "x402", x402Version: X402_VERSION, status: "pilot", network: cfg.network, asset: cfg.asset.address, payTo: cfg.payTo, erc7710: cfg.erc7710,
      routes: Object.entries(cfg.prices).map(([operationId, amount]) => {
        const r = ROUTES.find((x) => x.operationId === operationId)!;
        return { operationId, method: r.method, path: r.path, amount, freeAlternative: operationId === "waitForJob" ? "Poll GET /v1/jobs/{jobId} yourself, it is free." : null };
      }),
    };
  }

  return {
    config: cfg, info,
    /** Is this route priced, and if so did the caller attach a payment that the facilitator accepts? Charges nothing yet. */
    async gate(route: Route, p: { resource: string; method: string; header: string | undefined }): Promise<GateResult> {
      const accepts = requirementsFor(route);
      if (!accepts) return { kind: "free" };
      const resource = deps.apiBaseUrl + p.resource;
      if (p.method === "HEAD" || !p.header) return { kind: "challenge", challenge: challenge(route, resource, "PAYMENT-SIGNATURE header is required", accepts) };
      if (p.header.length > MAX_HEADER) return { kind: "challenge", challenge: challenge(route, resource, "PAYMENT-SIGNATURE header is too large", accepts) };
      let payload: Record<string, unknown>;
      try {
        const j = JSON.parse(Buffer.from(p.header, "base64").toString("utf8"));
        if (typeof j !== "object" || j === null || Array.isArray(j)) throw new Error("not an object");
        payload = j as Record<string, unknown>;
      } catch {
        return { kind: "challenge", challenge: challenge(route, resource, "PAYMENT-SIGNATURE is not base64 JSON", accepts) };
      }
      const acc = (payload.accepted ?? {}) as Record<string, unknown>;
      const accExtra = (typeof acc.extra === "object" && acc.extra !== null ? acc.extra : {}) as Record<string, unknown>;
      const chosen = payload.x402Version === X402_VERSION
        ? accepts.find((r) => acc.scheme === r.scheme && acc.network === r.network && same(acc.asset, r.asset) && same(acc.payTo, r.payTo) && String(acc.amount) === r.amount && (accExtra.assetTransferMethod ?? null) === (r.extra.assetTransferMethod ?? null))
        : undefined;
      if (!chosen) return { kind: "challenge", challenge: challenge(route, resource, "The payment does not match what this route accepts", accepts) };
      const v = await call("/verify", { x402Version: X402_VERSION, paymentPayload: payload, paymentRequirements: chosen });
      if (v.isValid !== true) return { kind: "challenge", challenge: challenge(route, resource, `Payment not valid${short(v.invalidReason) ? `: ${short(v.invalidReason)}` : ""}`, accepts) };
      return { kind: "paid", requirement: chosen, payload, resource };
    },
    /** Called only after the answer exists. If settling fails the caller gets a 402 and no data. */
    async settle(route: Route, paid: Extract<GateResult, { kind: "paid" }>): Promise<SettleResult> {
      const accepts = requirementsFor(route)!;
      const s = await call("/settle", { x402Version: X402_VERSION, paymentPayload: paid.payload, paymentRequirements: paid.requirement });
      const out = { success: s.success === true, transaction: short(s.transaction), network: short(s.network) || cfg.network, ...(short(s.payer) ? { payer: short(s.payer) } : {}) };
      if (!out.success) {
        const c = challenge(route, paid.resource, `Payment could not be settled${short(s.errorReason) ? `: ${short(s.errorReason)}` : ""}`, accepts);
        c.headers["PAYMENT-RESPONSE"] = b64(out);
        return { ok: false, challenge: c };
      }
      return { ok: true, headers: { "PAYMENT-RESPONSE": b64(out) } };
    },
  };
}
export type X402 = ReturnType<typeof createX402>;
