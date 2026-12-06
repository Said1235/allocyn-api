import { ROUTES } from "./routes.ts";
import type { ApiConfig } from "./config.ts";

type S = Record<string, unknown>;
const str: S = { type: "string" };
const nstr: S = { type: ["string", "null"] };
const int: S = { type: "integer" };
const ref = (n: string): S => ({ $ref: `#/components/schemas/${n}` });
const obj = (properties: Record<string, S>, required = Object.keys(properties)): S => ({ type: "object", additionalProperties: false, properties, required });
const hash64n: S = { type: ["string", "null"], pattern: "^[0-9a-f]{64}$" };

const JOB_STATUS = ["OPEN", "IN_PROGRESS", "VERIFIED", "NEEDS_REVISION", "INCONCLUSIVE"];
const addr: S = { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" };

export const SCHEMAS: Record<string, S> = {
  Health: obj({ status: { type: "string", enum: ["ok"] }, time: { type: "string", format: "date-time" }, checks: { type: "object", additionalProperties: { type: "string" }, description: "With `deep=true`: `chain` is `ok`; `copy` (only when a database copy is configured) is `ok`, `stale`, `failing` or `unavailable`." }, copy: obj({
    syncedAt: { type: ["string", "null"], format: "date-time", description: "When the indexer last wrote the position." },
    lagSeconds: { type: ["integer", "null"], description: "Seconds since `syncedAt`." },
    staleAfterSeconds: { type: "integer", description: "Older than this counts as stale (the indexer runs about every ten minutes)." },
    copiedThrough: { type: ["string", "null"], description: "The newest job id the copy has reached." },
    lastRun: { type: ["object", "null"], additionalProperties: false, description: "The newest recorded indexer run. Null when none was recorded.", properties: { ok: { type: "boolean" }, finishedAt: { type: "string", format: "date-time" }, newJobs: { type: "integer" }, refreshedJobs: { type: "integer" }, receipts: { type: "integer" }, failedRows: { type: "integer" }, rounds: { type: "integer" } } },
  }), }, ["status", "time", "checks"]),
  Meta: obj({
    name: { type: "string", enum: ["Allocyn"] }, sdkVersion: str,
    network: obj({ name: str, label: str, chainId: int, rpcUrl: str, explorerUrl: str, sdkAlias: str }),
    contractAddress: addr,
    contractProfile: obj({ name: str, sourceSha256: { type: "string", pattern: "^[0-9a-f]{64}$" }, limitsSource: { type: "string", enum: ["audited-source"] } }),
    readConsistency: { type: "string", enum: ["latest", "final"] }, canWrite: { type: "boolean", description: "Always false for this API: it holds no signer." },
    actor: nstr, api: obj({ version: { type: "string", enum: ["v1"] } }),
    payments: { type: ["object", "null"], additionalProperties: true, description: "The optional x402 payments pilot (Base Sepolia, test USDC). Null when it is off, which is the default. When on: the network, the token, the public `payTo` address and the priced routes, so an agent knows the price before calling." },
  }),
  Limits: obj({
    source: { type: "string", enum: ["contract"], description: "Read from the contract's get_limits() view." },
    contract: { $ref: "#/components/schemas/ContractLimits" },
    pinned: { $ref: "#/components/schemas/ContractLimits" },
    matchesPinned: { type: "boolean" },
    differences: { type: "array", items: str },
    schemaVersion: int,
    client: obj({ maxCriteria: int, maxTitleLength: int, maxDescriptionLength: int, maxCriterionLength: int, maxUrlLength: int }),
    contractSourceSha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
  }),
  ContractLimits: obj({ minCriteria: int, maxCriteria: int, maxTitleLength: int, maxDescriptionLength: int, maxCriterionLength: int, maxUrlLength: int, maxContentBytes: int, minEvidenceExcerptLength: int, maxEvidenceExcerptLength: int, maxDeliveriesPerJob: int }),
  Criterion: obj({ id: str, text: str }),
  Proof: obj({
    format: { type: "string", enum: ["allocyn.proof"], description: "Marks the answer as a portable proof pack." }, formatVersion: { type: "integer", enum: [1] },
    jobId: str, status: { type: "string", enum: JOB_STATUS }, final: { type: "boolean" },
    consistency: { type: "string", enum: ["latest", "final"] }, readAt: { type: "string", format: "date-time" },
    network: obj({ name: str, chainId: int }), contractUrl: str,
    facts: obj({
      contract: obj({ address: addr, chainId: int, sourceSha256: { type: "string", pattern: "^[0-9a-f]{64}$" } }),
      job: obj({ id: str, title: str, description: str, criteria: { type: "array", items: { $ref: "#/components/schemas/Criterion" } }, client: addr, worker: { oneOf: [addr, { type: "null" }] }, status: { type: "string", enum: JOB_STATUS }, deliveryCount: int, termsHash: hash64n, agreementHash: hash64n }),
      deliveries: { type: "array", items: obj({
        deliveryIndex: int, receiptId: str, url: str, status: { type: "string", enum: ["PENDING", "EVALUATED", "SUPERSEDED"] },
        overallStatus: { oneOf: [{ type: "string", enum: ["VERIFIED", "NEEDS_REVISION", "INCONCLUSIVE"] }, { type: "null" }] },
        evidenceHash: hash64n, evidenceSize: { type: ["integer", "null"] },
        results: { type: "array", items: obj({ criterionId: str, status: { type: "string", enum: ["MET", "NOT_MET", "UNVERIFIABLE"] }, reasonCode: str }) },
      }) },
    }),
    digest: obj({ algorithm: { type: "string", enum: ["sha256"] }, value: { type: "string", pattern: "^[0-9a-f]{64}$" }, covers: { type: "string", enum: ["facts"] } }),
    integrity: obj({ termsHashMatches: { type: ["boolean", "null"] }, agreementHashMatches: { type: ["boolean", "null"] } }),
    verify: { type: "array", items: str }, notes: { type: "array", items: str },
  }),
  JobSummary: obj({ id: { type: "string", pattern: "^job-[1-9][0-9]*$" }, title: str, status: { type: "string", enum: JOB_STATUS }, client: addr, worker: { oneOf: [addr, { type: "null" }] }, deliveryCount: int }),
  JobList: obj({ items: { type: "array", items: ref("JobSummary") }, nextCursor: { type: ["string", "null"], description: "Pass as `before` to continue. Null when there is nothing older." }, latest: { type: ["string", "null"], description: "The newest job id, or null when there are no jobs." }, scanned: { ...int, description: "How many job ids were read from the contract for this page. 0 when the list came from the database copy." }, source: { type: "string", enum: ["contract", "copy"], description: "Where this page was read from." }, syncedAt: { type: ["string", "null"], format: "date-time", description: "From the copy: when the indexer last ran. Null when read from the contract." }, notes: { type: "array", items: { type: "string" } } }),
  PreparedAction: obj({
    jobId: { type: "string" }, action: { type: "string", enum: ["accept", "submit", "evaluate"] }, status: { type: "string" }, final: { type: "boolean" },
    canProceed: { type: "boolean", description: "True when the contract would accept this action from the right account right now." },
    reasons: { type: "array", items: { type: "string" }, description: "Why not, when canProceed is false." },
    whoMaySign: { type: "string" }, actor: { type: "string" },
    intent: { type: ["object", "null"], description: "The contract call the person would sign. Null when canProceed is false." },
    sdk: { type: ["string", "null"], description: "The same call with @allocyn/sdk." },
    appLink: { type: ["string", "null"], description: "A link to the Allocyn app, when APP_URL is configured." },
    sent: { type: "boolean", description: "Always false: nothing is sent or signed here." },
    readAt: { type: "string", format: "date-time" }, next: { type: "string" }, notes: { type: "array", items: { type: "string" } },
   }, ["jobId", "action", "status", "final", "canProceed", "reasons", "whoMaySign", "intent", "sdk", "appLink", "sent", "readAt", "next", "notes"]),
  Stats: obj({
    source: { type: "string", enum: ["copy"], description: "Counted in the database copy, not read from the contract." },
    contract: { type: ["string", "null"] }, network: { type: ["string", "null"] },
    syncedAt: { type: ["string", "null"], format: "date-time", description: "When the indexer last ran. Jobs created since are not counted." },
    copiedThrough: { type: ["string", "null"], description: "The newest job id the copy has reached." },
    filter: obj({ client: { type: ["string", "null"] }, worker: { type: ["string", "null"] } }),
    jobs: obj({ total: int, byStatus: obj({ OPEN: int, IN_PROGRESS: int, VERIFIED: int, NEEDS_REVISION: int, INCONCLUSIVE: int }) }),
    receipts: { oneOf: [obj({ total: int, byOutcome: obj({ VERIFIED: int, NEEDS_REVISION: int, INCONCLUSIVE: int, PENDING: int }) }), { type: "null" }], description: "Null when filtering by client." },
    notes: { type: "array", items: str },
  }),
  AddressRecord: obj({
    address: addr, source: { type: "string", enum: ["copy"] },
    contract: { type: ["string", "null"] }, network: { type: ["string", "null"] },
    syncedAt: { type: ["string", "null"], format: "date-time", description: "When the indexer last ran." },
    copiedThrough: { type: ["string", "null"], description: "The newest job id the copy has reached." },
    asWorker: obj({ jobs: obj({ total: int, byStatus: obj({ OPEN: int, IN_PROGRESS: int, VERIFIED: int, NEEDS_REVISION: int, INCONCLUSIVE: int }) }), deliveries: obj({ total: int, byOutcome: obj({ VERIFIED: int, NEEDS_REVISION: int, INCONCLUSIVE: int, PENDING: int }) }) }),
    asClient: obj({ jobs: obj({ total: int, byStatus: obj({ OPEN: int, IN_PROGRESS: int, VERIFIED: int, NEEDS_REVISION: int, INCONCLUSIVE: int }) }) }),
    recent: obj({ asWorker: { type: "array", items: ref("JobSummary") }, asClient: { type: "array", items: ref("JobSummary") } }),
    notes: { type: "array", items: str },
  }),
  EventFeed: obj({
    items: { type: "array", items: obj({
      id: int, type: { type: "string", enum: ["job_created", "job_accepted", "delivery_submitted", "delivery_evaluated", "status_changed"] },
      jobId: { type: "string", pattern: "^job-[1-9][0-9]*$" },
      detectedAt: { type: "string", format: "date-time", description: "When the indexer saw the change, not when it happened on the network." },
      fromStatus: { type: ["string", "null"], enum: [...JOB_STATUS, null] }, toStatus: { type: ["string", "null"], enum: [...JOB_STATUS, null] },
      client: addr, worker: { oneOf: [addr, { type: "null" }] },
      data: { type: "object", additionalProperties: true, description: "Extra facts of the event, e.g. `deliveryCount`, or `receiptId`, `deliveryIndex` and `outcome` for a verdict." },
    }) },
    cursor: { ...int, description: "Pass as `after` to get what comes next." },
    source: { type: "string", enum: ["copy"] },
    syncedAt: { type: ["string", "null"], format: "date-time", description: "When the indexer last ran. No event after it is here." },
    waitedSeconds: { type: "number" }, notes: { type: "array", items: str },
  }),
  JobWait: obj({ changed: { type: "boolean", description: "False on the first call and when the wait ended with no change." }, version: { type: "string", pattern: "^[0-9a-f]{16}$" }, waitedSeconds: { type: "number" }, job: ref("Job") }),
  Badge: { type: "string", description: "An SVG image." },
  Job: obj({
    id: { type: "string", pattern: "^job-[1-9][0-9]*$" }, title: str, description: str,
    criteria: { type: "array", items: ref("Criterion") },
    client: addr, worker: { oneOf: [addr, { type: "null" }] },
    status: { type: "string", enum: JOB_STATUS },
    deliveryCount: int, receiptIds: { type: "array", items: { type: "string", pattern: "^rcpt-[1-9][0-9]*$" } },
    termsHash: hash64n, agreementHash: hash64n,
    integrity: obj({ termsHashMatches: { type: ["boolean", "null"] }, agreementHashMatches: { type: ["boolean", "null"] } }),
  }),
  CriterionResult: obj({ criterionId: str, status: { type: "string", enum: ["MET", "NOT_MET", "UNVERIFIABLE"] }, reasonCode: { type: "string", enum: ["MEETS_CRITERION", "REQUIREMENT_NOT_MET", "INSUFFICIENT_EVIDENCE"] }, evidenceExcerpt: { type: "string", description: "Literal quote from the deliverable. Plain text: never render as HTML." } }),
  Receipt: obj({
    id: { type: "string", pattern: "^rcpt-[1-9][0-9]*$" }, jobId: { type: "string", pattern: "^job-[1-9][0-9]*$" }, deliveryIndex: { type: "integer", minimum: 1 },
    worker: addr, url: str, status: { type: "string", enum: ["PENDING", "EVALUATED", "SUPERSEDED"] },
    agreementHash: hash64n, evidenceHash: hash64n, evidenceSize: { type: ["integer", "null"] },
    overallStatus: { oneOf: [{ type: "string", enum: ["VERIFIED", "NEEDS_REVISION", "INCONCLUSIVE"] }, { type: "null" }] },
    evaluationRequestedBy: { oneOf: [addr, { type: "null" }] },
    results: { type: "array", items: ref("CriterionResult") },
  }),
  ReceiptList: { type: "array", items: ref("Receipt") },
  Transaction: obj({
    txHash: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
    phase: { type: "string", enum: ["idle", "awaiting_wallet", "submitted", "in_consensus", "decided", "finalized", "cancelled", "timed_out", "undetermined", "rejected_by_user", "failed", "unknown"] },
    label: str, statusName: nstr, decided: { type: "boolean" }, failureMessage: nstr,
  }),
  ErrorResponse: obj({ success: { type: "boolean", enum: [false] }, error: obj({ code: { type: "string", enum: ["INVALID_ARGUMENT", "NOT_FOUND", "JOB_NOT_FOUND", "RECEIPT_NOT_FOUND", "METHOD_NOT_ALLOWED", "RATE_LIMITED", "FORBIDDEN", "UPSTREAM_UNAVAILABLE", "UPSTREAM_TIMEOUT", "DATA_INTEGRITY", "PAYMENT_REQUIRED", "CONTRACT_NOT_FOUND", "COPY_UNAVAILABLE", "INTERNAL"] }, message: str, retryable: { type: "boolean" }, field: str }, ["code", "message", "retryable"]) }),
};

const ERROR_TEXT: Record<number, string> = {
  400: "Invalid parameter.", 404: "Not found.", 429: "Rate limit exceeded. See Retry-After.",
  502: "The network or contract answered badly or not at all.", 503: "The network did not answer, or the optional database copy is not configured.", 504: "The network took too long to answer.",
};

export function buildOpenApi(cfg: Pick<ApiConfig, "apiBaseUrl" | "network"> & { x402?: ApiConfig["x402"] }): S {
  const paths: Record<string, S> = {};
  for (const r of ROUTES) {
    const parameters: S[] = r.pathParams.map((p) => ({ name: p.name, in: "path", required: true, description: p.description, schema: p.schema, example: p.example }));
    if (r.chainRead) parameters.push({ name: "consistency", in: "query", required: false, description: '"latest" (default) includes non-final state; "final" reads finalized state only (genlayer-js `latest-final`).', schema: { type: "string", enum: ["latest", "final"] } });
    for (const q of r.query ?? []) parameters.push({ name: q.name, in: "query", required: !!q.required, description: q.description, schema: { type: q.schema.type, ...(q.schema.enum ? { enum: q.schema.enum } : {}), ...(q.schema.pattern ? { pattern: q.schema.pattern } : {}), ...(q.schema.minimum !== undefined ? { minimum: q.schema.minimum } : {}), ...(q.schema.maximum !== undefined ? { maximum: q.schema.maximum } : {}) }, example: q.example });
    if (r.deep) parameters.push({ name: "deep", in: "query", required: false, description: "`true` also reads the contract once.", schema: { type: "string", enum: ["true", "false"] } });
    const responses: Record<string, S> = {
      "200": {
        description: "Success.",
        headers: { "X-Request-Id": { schema: str }, "X-RateLimit-Limit": { schema: int }, "X-RateLimit-Remaining": { schema: int } },
        content: r.contentType ? { [r.contentType]: { schema: ref(r.schemaRef) } } : { "application/json": { schema: obj({ success: { type: "boolean", enum: [true] }, data: ref(r.schemaRef) }) } },
      },
    };
    const errContent = r.contentType ? { [r.contentType]: { schema: ref("Badge") } } : { "application/json": { schema: ref("ErrorResponse") } };
    for (const e of r.errors) responses[String(e)] = { description: ERROR_TEXT[e] ?? "Error.", content: errContent };
    if (cfg.x402?.prices[r.operationId]) responses["402"] = { description: `Payment required (x402 pilot, ${cfg.x402.network}, test USDC). Price: ${cfg.x402.prices[r.operationId]} atomic units. Pay as described in the PAYMENT-REQUIRED header, then repeat the request with PAYMENT-SIGNATURE.`, headers: { "PAYMENT-REQUIRED": { description: "Base64 JSON with the accepted payment options.", schema: str } } };
    responses["500"] = { description: "Unexpected server error (no details are exposed).", content: errContent };
    paths[r.path] = { [r.method.toLowerCase()]: { operationId: r.operationId, tags: [r.tag], summary: r.summary, description: r.description, parameters, responses } };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Allocyn API", version: "1.8.0",
      description: "Read-only REST API over the Allocyn contract on GenLayer. It reads the contract; it holds no database, no wallet and no key. Writes (create, accept, submit, evaluate) are signed by the caller's own wallet with @allocyn/sdk.",
    },
    servers: [{ url: cfg.apiBaseUrl }],
    tags: [{ name: "System" }, { name: "Jobs" }, { name: "Receipts" }, { name: "Transactions" }],
    paths,
    components: { schemas: SCHEMAS },
  };
}
