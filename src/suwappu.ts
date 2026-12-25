/**
 * Current managed-wallet REST bridge.
 *
 * The published SDK used by this repo predates these helpers. Keep the raw
 * HTTP contract here so strategy code does not blur quote preparation with
 * the money-moving managed execution boundary.
 */
/** Read per call: the CLI loads .env after its imports have been evaluated. */
export function apiBaseUrl(): string {
  return (process.env.SUWAPPU_API_URL || "https://api.suwappu.bot").replace(/\/+$/, "");
}

const DEFAULT_OPERATION_TIMEOUT_MS = 25_000;
const MAX_OPERATION_TIMEOUT_MS = 30_000;

export function operationTimeoutMs(): number {
  const raw = process.env.SUWAPPU_OPERATION_TIMEOUT_MS ?? String(DEFAULT_OPERATION_TIMEOUT_MS);
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 100 || value > MAX_OPERATION_TIMEOUT_MS) {
    throw new Error("SUWAPPU_OPERATION_TIMEOUT_MS must be between 100 and 30000 milliseconds");
  }
  return value;
}

function emitApiEvent(
  operation: string,
  outcome: "success" | "http_error" | "protocol_error" | "timeout" | "network_error",
  startedAt: number,
  status?: number,
): void {
  if (!/^(1|true)$/i.test(process.env.SUWAPPU_API_EVENTS ?? "")) return;
  const event: Record<string, string | number> = {
    operation,
    outcome,
    duration_ms: Math.round((performance.now() - startedAt) * 10) / 10,
  };
  if (status !== undefined) event.status = status;
  // Deliberately no credentials, wallet addresses, quote/swap IDs, request or
  // response bodies, error messages, or strategy inputs.
  console.error(`suwappu_api_event ${JSON.stringify(event)}`);
}

async function fetchWithDeadline(input: string, init: RequestInit = {}): Promise<Response> {
  return fetch(input, {
    ...init,
    signal: AbortSignal.timeout(operationTimeoutMs()),
  });
}

export interface ManagedSwapResult {
  swapId: string;
  status: string;
  txHash?: string;
  pollUrl?: string;
}

/** HTTP 202: an org policy wants a human decision. Nothing has been sent. */
export interface ManagedSwapApprovalRequired {
  approvalId: string;
  reason?: string;
  expiresAt?: string;
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "consumed";

export interface ManagedApproval {
  approvalId: string;
  status: ApprovalStatus;
  reason?: string;
  expiresAt?: string;
}

export interface ManagedQuote {
  id: string;
  toAmount: string;
  fromDecimals: number;
  toDecimals: number;
}

export interface TokenPrice {
  usd: number;
  change_24h: number;
}

export interface ManagedSwapStatus {
  swapId: string;
  status: string;
  txHash?: string;
  fromChain?: string;
  toChain?: string;
  fromToken?: string;
  toToken?: string;
  fromAmount?: string;
  toAmount?: string;
  errorMessage?: string;
  createdAt?: string;
  completedAt?: string;
}

export interface ManagedSwapSimulation {
  wouldExecute: boolean;
  quoteId: string;
  warnings: string[];
  checks: Array<{ name: string; status: string; detail: string }>;
}

interface ErrorBody {
  success?: boolean;
  error?: string;
  error_code?: string;
  code?: string;
  message?: string;
  detail?: string;
}

interface ManagedSwapResponse extends ErrorBody {
  swap_id?: string | number;
  status?: string;
  tx_hash?: string | null;
  tracking?: { poll_url?: string };
  approval_id?: string;
  reason?: string | null;
  expires_at?: string;
}

interface ManagedSwapStatusResponse extends ErrorBody {
  swap_id?: string | number;
  status?: string;
  tx_hash?: string | null;
  from_chain?: string;
  to_chain?: string;
  from_token?: string;
  to_token?: string;
  from_amount?: string;
  to_amount?: string | null;
  error_message?: string | null;
  created_at?: string;
  completed_at?: string | null;
}

interface SimulationResponse extends ErrorBody {
  quote_id?: string;
  would_execute?: boolean;
  warnings?: unknown[];
  checks?: Array<{ name?: unknown; status?: unknown; detail?: unknown }>;
}

/**
 * What a failed /swap/execute response proves about the trade.
 *
 * - `refused`: definitely not executed.
 * - `retry_same_key`: definitely not executed; the server asks for a retry.
 * - `unknown`: it may have been broadcast. Never replace the intent.
 */
export type ExecuteFailure = "refused" | "retry_same_key" | "unknown";

export class ManagedSwapRequestError extends Error {
  readonly httpStatus?: number;
  readonly failure: ExecuteFailure;

  constructor(message: string, options: { httpStatus?: number; failure?: ExecuteFailure } = {}) {
    super(message);
    this.name = "ManagedSwapRequestError";
    this.httpStatus = options.httpStatus;
    this.failure = options.failure ?? "refused";
  }
}

/**
 * The API reports an unconfirmed broadcast as a plain HTTP 400 whose body has
 * no `success` field, the same shape as an ordinary validation error. Only an
 * explicit `success: false` turns a 400 into proof that nothing was sent.
 */
function classifyExecuteFailure(status: number, body: ManagedSwapResponse): ExecuteFailure {
  if ([401, 402, 403, 422, 429].includes(status)) return "refused";
  const explicit = body.success === false;
  if (
    status === 503
    && explicit
    && (body.code === "POLICY_CHECK_UNAVAILABLE" || body.error_code === "UPSTREAM_ERROR")
  ) return "retry_same_key";
  // Another request already used this approval, so a trade may be in flight.
  if (status === 409 || body.status === "consumed") return "unknown";
  if (explicit && status >= 400 && status < 500 && status !== 408) return "refused";
  return "unknown";
}

function errorMessage(body: ErrorBody, fallback: string): string {
  // Mapped errors carry a generic label in `error` and the cause in `message`.
  return body.message ?? body.error ?? body.detail ?? fallback;
}

async function readJson<T>(response: Response): Promise<T> {
  try {
    const body = await response.json();
    return (body && typeof body === "object" ? body : {}) as T;
  } catch {
    return {} as T;
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
}

export function isSuccessfulSwapStatus(status: string): boolean {
  return ["completed", "confirmed"].includes(status.toLowerCase());
}

export function isFailedSwapStatus(status: string): boolean {
  return ["failed", "cancelled"].includes(status.toLowerCase());
}

/**
 * `unknown` means the server itself cannot tell, and a failed swap that has a
 * transaction hash was broadcast and may have moved funds. Both need a person.
 */
export function swapNeedsReview(status: string, txHash?: string): boolean {
  return status.toLowerCase() === "unknown" || (isFailedSwapStatus(status) && !!txHash);
}

/** Current USD prices. A missing or non-positive price is left out, never reported as 0. */
export async function getTokenPrices(
  apiKey: string,
  symbols: string[],
): Promise<Record<string, TokenPrice>> {
  const response = await fetchWithDeadline(
    `${apiBaseUrl()}/v1/agent/prices?symbols=${encodeURIComponent(symbols.join(","))}`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );
  const body = await readJson<ErrorBody & {
    prices?: Record<string, { usd?: number; change_24h?: number | null }>;
  }>(response);
  if (!response.ok) {
    throw new Error(errorMessage(body, `Price request failed (${response.status})`));
  }
  const prices: Record<string, TokenPrice> = {};
  for (const [symbol, entry] of Object.entries(body.prices ?? {})) {
    const usd = Number(entry?.usd);
    if (!Number.isFinite(usd) || usd <= 0) continue;
    prices[symbol.toUpperCase()] = { usd, change_24h: entry.change_24h ?? 0 };
  }
  return prices;
}

/** One USD price, or undefined when it cannot be read right now. */
export async function getTokenPriceUsd(apiKey: string, token: string): Promise<number | undefined> {
  try {
    return (await getTokenPrices(apiKey, [token]))[token.toUpperCase()]?.usd;
  } catch {
    return undefined;
  }
}

const verifiedWallets = new Set<string>();

/**
 * The managed wallet every live quote is bound to. The server refuses to
 * execute a quote made for any other address, so a missing or foreign address
 * stops live mode before anything is quoted.
 */
export async function requireManagedWallet(apiKey: string): Promise<string> {
  const wallet = process.env.SUWAPPU_MANAGED_WALLET_ADDRESS?.trim() ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
    throw new Error(
      "Live execution needs SUWAPPU_MANAGED_WALLET_ADDRESS set to your Suwappu-managed EVM wallet (GET /v1/agent/wallets lists it)",
    );
  }
  const cacheKey = `${apiBaseUrl()}|${apiKey}|${wallet.toLowerCase()}`;
  if (verifiedWallets.has(cacheKey)) return wallet;

  const response = await fetchWithDeadline(`${apiBaseUrl()}/v1/agent/wallets`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = await readJson<ErrorBody & {
    wallets?: Array<{ address?: string; chain_type?: string }>;
  }>(response);
  if (!response.ok || !Array.isArray(body.wallets)) {
    throw new Error(`Could not verify the managed wallet: ${errorMessage(body, `HTTP ${response.status}`)}`);
  }
  const owned = body.wallets.some((entry) => (
    entry.chain_type === "evm" && entry.address?.toLowerCase() === wallet.toLowerCase()
  ));
  if (!owned) {
    throw new Error("SUWAPPU_MANAGED_WALLET_ADDRESS is not a managed EVM wallet of this API key; refusing live execution");
  }
  verifiedWallets.add(cacheKey);
  return wallet;
}

/** A quote that can be executed: bound to the managed wallet and checked against the request. */
export async function getManagedQuote(
  apiKey: string,
  terms: { fromToken: string; toToken: string; amount: string; chain: string },
): Promise<ManagedQuote> {
  const walletAddress = await requireManagedWallet(apiKey);
  const response = await fetchWithDeadline(`${apiBaseUrl()}/v1/agent/quote`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from_token: terms.fromToken,
      to_token: terms.toToken,
      amount: terms.amount,
      chain: terms.chain,
      wallet_address: walletAddress,
    }),
  });
  const body = await readJson<ErrorBody & {
    quote_id?: string;
    chain_type?: string;
    amount_in?: string;
    amount_out?: string;
    from_token?: { symbol?: string; decimals?: number };
    to_token?: { symbol?: string; decimals?: number };
  }>(response);
  if (!response.ok) throw new Error(errorMessage(body, `Quote failed (${response.status})`));

  const amount = Number(terms.amount);
  const fromDecimals = body.from_token?.decimals;
  const toDecimals = body.to_token?.decimals;
  // The API cuts the amount to the token's smallest unit.
  const tolerance = amount * 1e-6 + 10 ** -(fromDecimals ?? 0);
  if (
    !body.quote_id
    || body.chain_type !== "evm"
    || body.from_token?.symbol?.toUpperCase() !== terms.fromToken.toUpperCase()
    || body.to_token?.symbol?.toUpperCase() !== terms.toToken.toUpperCase()
    || !Number.isInteger(fromDecimals)
    || !Number.isInteger(toDecimals)
    || !(Math.abs(Number(body.amount_in) - amount) <= tolerance)
    || !(Number(body.amount_out) > 0)
  ) {
    throw new Error("Quote response does not match the requested trade; refusing to execute it");
  }
  return {
    id: body.quote_id,
    toAmount: String(body.amount_out),
    fromDecimals: fromDecimals as number,
    toDecimals: toDecimals as number,
  };
}

export async function simulateManagedSwap(
  apiKey: string,
  quoteId: string,
  walletAddress?: string,
): Promise<ManagedSwapSimulation> {
  if (!apiKey) throw new Error("SUWAPPU_API_KEY is required for swap simulation");

  const startedAt = performance.now();
  let response: Response;
  try {
    response = await fetchWithDeadline(`${apiBaseUrl()}/v1/agent/swap/simulate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        quote_id: quoteId,
        ...(walletAddress ? { wallet_address: walletAddress } : {}),
      }),
    });
  } catch (error) {
    const timeout = isTimeout(error);
    emitApiEvent("simulate_swap", timeout ? "timeout" : "network_error", startedAt);
    throw new ManagedSwapRequestError(
      `Swap simulation ${timeout ? "timed out" : "transport failed"}`,
    );
  }
  const body = await readJson<SimulationResponse>(response);
  if (!response.ok) {
    emitApiEvent("simulate_swap", "http_error", startedAt, response.status);
    throw new ManagedSwapRequestError(
      errorMessage(body, `Swap simulation failed (${response.status})`),
      { httpStatus: response.status },
    );
  }

  if (typeof body.would_execute !== "boolean" || !body.quote_id) {
    emitApiEvent("simulate_swap", "protocol_error", startedAt, response.status);
    throw new ManagedSwapRequestError("Malformed swap simulation response");
  }
  emitApiEvent("simulate_swap", "success", startedAt, response.status);

  return {
    wouldExecute: body.would_execute,
    quoteId: body.quote_id,
    warnings: Array.isArray(body.warnings) ? body.warnings.map(String) : [],
    checks: Array.isArray(body.checks)
      ? body.checks.map((check) => ({
          name: String(check.name ?? ""),
          status: String(check.status ?? ""),
          detail: String(check.detail ?? ""),
        }))
      : [],
  };
}

/** Submit a fresh quote, or a trade the wallet owner has approved. */
export async function executeManagedSwap(
  apiKey: string,
  submission: { quoteId: string } | { approvalId: string },
  options: { idempotencyKey: string },
): Promise<ManagedSwapResult | ManagedSwapApprovalRequired> {
  if (!apiKey) throw new Error("SUWAPPU_API_KEY is required for managed execution");
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(options.idempotencyKey)) {
    throw new Error("idempotencyKey must be 1-64 characters using A-Z, a-z, 0-9, _, ., :, or -");
  }

  let response: Response;
  const startedAt = performance.now();
  try {
    response = await fetchWithDeadline(`${apiBaseUrl()}/v1/agent/swap/execute`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": options.idempotencyKey,
      },
      body: JSON.stringify("approvalId" in submission
        ? { approval_id: submission.approvalId }
        : { quote_id: submission.quoteId }),
    });
  } catch (error) {
    const timeout = isTimeout(error);
    emitApiEvent("execute_managed_swap", timeout ? "timeout" : "network_error", startedAt);
    throw new ManagedSwapRequestError(
      `Managed swap ${timeout ? "timed out" : "transport failed"}`,
      { failure: "unknown" },
    );
  }

  const body = await readJson<ManagedSwapResponse>(response);
  if (!response.ok) {
    emitApiEvent("execute_managed_swap", "http_error", startedAt, response.status);
    throw new ManagedSwapRequestError(
      errorMessage(body, `Swap execution failed (${response.status})`),
      { httpStatus: response.status, failure: classifyExecuteFailure(response.status, body) },
    );
  }
  if (response.status === 202 && body.approval_id && body.swap_id === undefined) {
    emitApiEvent("execute_managed_swap", "success", startedAt, response.status);
    return {
      approvalId: body.approval_id,
      ...(body.reason ? { reason: body.reason } : {}),
      ...(body.expires_at ? { expiresAt: body.expires_at } : {}),
    };
  }
  if (body.swap_id === undefined || typeof body.status !== "string") {
    emitApiEvent("execute_managed_swap", "protocol_error", startedAt, response.status);
    throw new ManagedSwapRequestError("Malformed managed swap response", { failure: "unknown" });
  }
  emitApiEvent("execute_managed_swap", "success", startedAt, response.status);

  return {
    swapId: String(body.swap_id),
    status: body.status,
    ...(body.tx_hash ? { txHash: body.tx_hash } : {}),
    ...(body.tracking?.poll_url ? { pollUrl: body.tracking.poll_url } : {}),
  };
}

/** Read the owner's decision on a trade that is waiting for approval. */
export async function getManagedApproval(apiKey: string, approvalId: string): Promise<ManagedApproval> {
  const startedAt = performance.now();
  let response: Response;
  try {
    response = await fetchWithDeadline(
      `${apiBaseUrl()}/v1/agent/approvals/${encodeURIComponent(approvalId)}`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
    );
  } catch (error) {
    const timeout = isTimeout(error);
    emitApiEvent("get_approval", timeout ? "timeout" : "network_error", startedAt);
    throw new ManagedSwapRequestError(`Approval check ${timeout ? "timed out" : "transport failed"}`);
  }
  const body = await readJson<ErrorBody & {
    approval_id?: string;
    status?: string;
    reason?: string | null;
    expires_at?: string;
  }>(response);
  if (!response.ok) {
    emitApiEvent("get_approval", "http_error", startedAt, response.status);
    throw new ManagedSwapRequestError(
      errorMessage(body, `Approval check failed (${response.status})`),
      { httpStatus: response.status },
    );
  }
  if (
    body.approval_id !== approvalId
    || !["pending", "approved", "denied", "expired", "consumed"].includes(body.status ?? "")
  ) {
    emitApiEvent("get_approval", "protocol_error", startedAt, response.status);
    throw new ManagedSwapRequestError("Malformed approval response");
  }
  emitApiEvent("get_approval", "success", startedAt, response.status);
  return {
    approvalId,
    status: body.status as ApprovalStatus,
    ...(body.reason ? { reason: body.reason } : {}),
    ...(body.expires_at ? { expiresAt: body.expires_at } : {}),
  };
}

export async function getManagedSwapStatus(
  apiKey: string,
  swapId: string,
): Promise<ManagedSwapStatus> {
  if (!apiKey) throw new Error("SUWAPPU_API_KEY is required for swap reconciliation");
  const startedAt = performance.now();
  let response: Response;
  try {
    response = await fetchWithDeadline(`${apiBaseUrl()}/v1/agent/swap/status/${encodeURIComponent(swapId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
  } catch (error) {
    const timeout = isTimeout(error);
    emitApiEvent("get_swap_status", timeout ? "timeout" : "network_error", startedAt);
    throw new ManagedSwapRequestError(
      `Swap reconciliation ${timeout ? "timed out" : "transport failed"}`,
    );
  }
  const body = await readJson<ManagedSwapStatusResponse>(response);
  if (!response.ok) {
    emitApiEvent("get_swap_status", "http_error", startedAt, response.status);
    throw new ManagedSwapRequestError(
      errorMessage(body, `Swap status failed (${response.status})`),
      { httpStatus: response.status },
    );
  }
  if (body.swap_id === undefined || typeof body.status !== "string") {
    emitApiEvent("get_swap_status", "protocol_error", startedAt, response.status);
    throw new ManagedSwapRequestError("Malformed managed swap status response");
  }
  emitApiEvent("get_swap_status", "success", startedAt, response.status);

  return {
    swapId: String(body.swap_id),
    status: body.status,
    ...(body.tx_hash ? { txHash: body.tx_hash } : {}),
    ...(body.from_chain ? { fromChain: body.from_chain } : {}),
    ...(body.to_chain ? { toChain: body.to_chain } : {}),
    ...(body.from_token ? { fromToken: body.from_token } : {}),
    ...(body.to_token ? { toToken: body.to_token } : {}),
    ...(body.from_amount ? { fromAmount: body.from_amount } : {}),
    ...(body.to_amount ? { toAmount: body.to_amount } : {}),
    ...(body.error_message ? { errorMessage: body.error_message } : {}),
    ...(body.created_at ? { createdAt: body.created_at } : {}),
    ...(body.completed_at ? { completedAt: body.completed_at } : {}),
  };
}
