import { NETWORKS, isNetworkName } from "@allocyn/sdk";
import type { NetworkName } from "@allocyn/sdk";
import { assertPublicKey, CopyError } from "./copy.ts";
import { parseX402, X402ConfigError } from "./x402.ts";
import type { X402Config } from "./x402.ts";

export interface ApiConfig {
  nodeEnv: "development" | "test" | "production";
  network: NetworkName;
  contractAddress: string | null; // null = use the SDK's address for the network
  apiBaseUrl: string;
  /** Where the Allocyn web app lives (https). Used only to build links in prepared actions. Optional. */
  appUrl: string | null;
  /** Optional database copy (Supabase), read with the PUBLIC key only. Null = the stats endpoint answers 503. */
  copy: { url: string; publishableKey: string } | null;
  corsOrigins: string[]; // exact origins, or ["*"]
  port: number;
  host: string;
  rateLimit: { max: number; windowMs: number };
  /** Optional shared counter store (Upstash Redis REST) so the limit holds across instances. Counters only. */
  rateLimitStore: { url: string; token: string } | null;
  trustProxy: boolean;
  readConsistency: "latest" | "final";
  requestTimeoutMs: number;
  /** Optional x402 payments pilot (Base Sepolia). Null = off, which is the default. */
  x402?: X402Config | null;
}

export class ConfigError extends Error {
  constructor(message: string) { super(message); this.name = "ConfigError"; }
}

const int = (name: string, v: string | undefined, def: number, min: number, max: number): number => {
  if (v === undefined || v === "") return def;
  if (!/^[0-9]+$/.test(v)) throw new ConfigError(`${name} must be a whole number.`);
  const n = Number(v);
  if (n < min || n > max) throw new ConfigError(`${name} must be between ${min} and ${max}.`);
  return n;
};

/**
 * Reads the environment. Fails fast with a clear message instead of starting half-configured.
 * No variable may hold a private key or seed phrase. The only credential accepted is the optional token of the
 * rate-limit counter store, which can increment counters and nothing else.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): ApiConfig {
  for (const k of Object.keys(env)) {
    if (/^(PRIVATE_KEY|SEED|MNEMONIC|WALLET_KEY|SECRET_KEY)/i.test(k) && env[k]) {
      throw new ConfigError(`${k} is set. The Allocyn API never uses private keys or seed phrases; remove it from the environment.`);
    }
    if (/^SUPABASE_(SECRET_KEY|SERVICE_ROLE_KEY)$/.test(k) && env[k]) {
      throw new ConfigError(`${k} is set. The API only reads the database copy with the public key (SUPABASE_PUBLISHABLE_KEY). The secret key belongs to the indexer and nowhere else; remove it from the environment.`);
    }
  }
  const nodeEnv = (env.NODE_ENV ?? "development") as ApiConfig["nodeEnv"];
  if (!["development", "test", "production"].includes(nodeEnv)) throw new ConfigError("NODE_ENV must be development, test or production.");

  const network = env.GENLAYER_NETWORK ?? "studionet";
  if (!isNetworkName(network)) throw new ConfigError(`GENLAYER_NETWORK must be one of: ${Object.keys(NETWORKS).join(", ")}.`);

  const rpc = env.GENLAYER_RPC_URL?.trim();
  if (rpc && rpc.replace(/\/+$/, "") !== NETWORKS[network].rpcUrl.replace(/\/+$/, "")) {
    throw new ConfigError(`GENLAYER_RPC_URL differs from the ${NETWORKS[network].label} RPC (${NETWORKS[network].rpcUrl}). genlayer-js 1.1.8 uses its own network preset and this API does not override it; leave GENLAYER_RPC_URL empty or set it to that value.`);
  }

  const addr = env.ALLOCYN_CONTRACT_ADDRESS?.trim() || null;
  if (addr && !/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new ConfigError("ALLOCYN_CONTRACT_ADDRESS must be a 0x address with 40 hex characters.");

  const port = int("PORT", env.PORT, 8787, 0, 65535);
  const apiBaseUrl = (env.API_BASE_URL?.trim() || `http://localhost:${port}`).replace(/\/+$/, "");
  try { new URL(apiBaseUrl); } catch { throw new ConfigError("API_BASE_URL must be an absolute URL."); }

  let appUrl: string | null = null;
  const rawApp = env.APP_URL?.trim();
  if (rawApp) {
    let u: URL; try { u = new URL(rawApp); } catch { throw new ConfigError("APP_URL must be an absolute URL."); }
    if (u.protocol !== "https:" && !(nodeEnv !== "production" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))) throw new ConfigError("APP_URL must use https.");
    appUrl = u.origin + u.pathname.replace(/\/+$/, "");
  }

  let copy: ApiConfig["copy"] = null;
  const dbUrl = env.SUPABASE_URL?.trim() || "";
  const dbKey = env.SUPABASE_PUBLISHABLE_KEY?.trim() || "";
  if (!!dbUrl !== !!dbKey) throw new ConfigError("Set both SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY, or neither.");
  if (dbUrl) {
    let u: URL; try { u = new URL(dbUrl); } catch { throw new ConfigError("SUPABASE_URL must be an absolute URL."); }
    if (u.protocol !== "https:" && !(nodeEnv !== "production" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))) throw new ConfigError("SUPABASE_URL must use https.");
    try { assertPublicKey(dbKey); } catch (e) { throw new ConfigError(`SUPABASE_PUBLISHABLE_KEY: ${e instanceof CopyError ? e.message : "not valid."}`); }
    copy = { url: u.origin, publishableKey: dbKey };
  }

  const rawCors = env.CORS_ORIGINS?.trim();
  let corsOrigins: string[];
  if (rawCors === undefined || rawCors === "") corsOrigins = nodeEnv === "production" ? [] : ["*"];
  else corsOrigins = rawCors.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  for (const o of corsOrigins) {
    if (o !== "*" && !/^https?:\/\/[^/\s]+$/.test(o)) throw new ConfigError(`CORS_ORIGINS has an invalid origin: ${o}`);
  }
  if (nodeEnv === "production" && corsOrigins.includes("*")) throw new ConfigError("CORS_ORIGINS=* is not allowed in production. List the exact origins.");

  const rc = env.READ_CONSISTENCY ?? "latest";
  if (rc !== "latest" && rc !== "final") throw new ConfigError('READ_CONSISTENCY must be "latest" or "final".');

  const storeUrl = (env.UPSTASH_REDIS_REST_URL ?? env.KV_REST_API_URL)?.trim() || "";
  const storeToken = (env.UPSTASH_REDIS_REST_TOKEN ?? env.KV_REST_API_TOKEN)?.trim() || "";
  if (!!storeUrl !== !!storeToken) throw new ConfigError("Set both the rate-limit store URL and token (UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN), or neither.");
  if (storeUrl) { let u: URL; try { u = new URL(storeUrl); } catch { throw new ConfigError("UPSTASH_REDIS_REST_URL must be an absolute URL."); } if (u.protocol !== "https:") throw new ConfigError("UPSTASH_REDIS_REST_URL must use https."); }

  let x402: X402Config | null;
  try { x402 = parseX402(env, nodeEnv); } catch (e) { if (e instanceof X402ConfigError) throw new ConfigError(e.message); throw e; }

  return {
    nodeEnv, network, contractAddress: addr, apiBaseUrl, appUrl, copy, corsOrigins, port,
    host: env.HOST?.trim() || "0.0.0.0",
    rateLimit: { max: int("RATE_LIMIT_MAX", env.RATE_LIMIT_MAX, 60, 1, 100000), windowMs: int("RATE_LIMIT_WINDOW_MS", env.RATE_LIMIT_WINDOW_MS, 60000, 1000, 3600000) },
    rateLimitStore: storeUrl ? { url: storeUrl, token: storeToken } : null,
    trustProxy: env.TRUST_PROXY === "true",
    readConsistency: rc,
    requestTimeoutMs: int("REQUEST_TIMEOUT_MS", env.REQUEST_TIMEOUT_MS, 25000, 1000, 120000),
    x402,
  };
}
