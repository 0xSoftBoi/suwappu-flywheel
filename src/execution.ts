/**
 * Durable managed-execution coordinator.
 *
 * A strategy decision is not a fill. This journal persists one idempotency key
 * before submission, simulates every fresh quote, and reconciles a known
 * swap_id before callers are allowed to account for an outcome.
 *
 * An intent whose earlier submission may have executed is never closed by a
 * later refusal. It ends with a reconciled swap or an operator's decision.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { readJsonFile, writeJsonAtomic } from "./storage.js";
import {
  executeManagedSwap,
  getManagedApproval,
  getManagedSwapStatus,
  isFailedSwapStatus,
  isSuccessfulSwapStatus,
  ManagedSwapRequestError,
  simulateManagedSwap,
  swapNeedsReview,
  type ApprovalStatus,
  type ManagedSwapStatus,
} from "./suwappu.js";

export type ExecutionPhase =
  | "prepared"
  | "submitting"
  | "awaiting_approval"
  | "submitted"
  | "completed"
  | "failed"
  | "outcome_unknown"
  | "needs_review";

export interface EconomicTerms {
  fromToken: string;
  toToken: string;
  amount: string;
  chain: string;
}

export interface ExecutionIntent {
  id: string;
  strategy: string;
  actionKey: string;
  phase: ExecutionPhase;
  terms: EconomicTerms;
  context?: Record<string, string | number | boolean | null>;
  quoteId?: string;
  quotedToAmount?: string;
  fromDecimals?: number;
  toDecimals?: number;
  /** First time a submission left this process. */
  submittedAt?: string;
  /** Set while a quote submission may have executed without a known swap_id. */
  ambiguousAt?: string;
  approvalId?: string;
  approvalStatus?: ApprovalStatus;
  approvalReason?: string;
  approvalExpiresAt?: string;
  /** Last time the approval itself was submitted for execution. */
  approvalSubmittedAt?: string;
  /** Set when an operator closed the intent after checking swap history. */
  settledAt?: string;
  swapId?: string;
  swapStatus?: string;
  txHash?: string;
  actualFromAmount?: string;
  actualToAmount?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  accountedAt?: string;
}

export interface ExecutionReceipt {
  intent: ExecutionIntent;
  simulation?: {
    wouldExecute: boolean;
    warnings: string[];
    checks: Array<{ name: string; status: string; detail: string }>;
  };
}

export interface QuoteForExecution {
  id: string;
  toAmount: string;
  fromDecimals?: number;
  toDecimals?: number;
}

export class ExecutionLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExecutionLockError";
  }
}

/**
 * The server checks expiry before it re-quotes an approved trade and does not
 * check it again when it uses the approval, so a request that lost its answer
 * can still execute shortly after the approval has lapsed.
 */
const APPROVAL_IN_FLIGHT_MS = 5 * 60 * 1000;

function stateDir(): string {
  return process.env.SUWAPPU_FLYWHEEL_STATE_DIR ?? join(homedir(), ".suwappu-flywheel");
}

function journalFile(): string {
  return join(stateDir(), "execution-journal.json");
}

function executionLockFile(): string {
  return join(stateDir(), "execution.lock");
}

function acquireExecutionLock(): () => void {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const path = executionLockFile();
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ExecutionLockError(
        `Live execution lock ${path} already exists; another writer may be active. Stop live writers and reconcile before treating it as stale`,
      );
    }
    throw error;
  }

  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }), "utf-8");
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(path);
    throw error;
  }

  const release = () => {
    process.off("exit", release);
    closeSync(fd);
    unlinkSync(path);
  };
  // A signal handler that calls process.exit() skips `finally`. The journal is
  // already durable, so a stopped daemon must not lock out its own restart.
  process.once("exit", release);
  return release;
}

function isExecutionJournal(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((candidate) => {
    if (!candidate || typeof candidate !== "object") return false;
    const entry = candidate as Partial<ExecutionIntent>;
    return (
      typeof entry.id === "string"
      && typeof entry.strategy === "string"
      && typeof entry.actionKey === "string"
      && typeof entry.phase === "string"
      && !!entry.terms
      && typeof entry.terms.fromToken === "string"
      && typeof entry.terms.toToken === "string"
      && typeof entry.terms.amount === "string"
      && typeof entry.terms.chain === "string"
      && typeof entry.createdAt === "string"
      && typeof entry.updatedAt === "string"
    );
  });
}

function loadJournal(): ExecutionIntent[] {
  const entries = readJsonFile<ExecutionIntent[]>(journalFile(), () => [], isExecutionJournal);
  // Journals written before 2.1 stored the API's base-unit amounts as if they
  // were token amounts.
  for (const entry of entries) {
    const keep = (value: string) => (entry.accountedAt ? value : undefined);
    if (entry.actualFromAmount) {
      entry.actualFromAmount = tokenAmount(entry.actualFromAmount, entry.terms.amount) ?? keep(entry.actualFromAmount);
    }
    if (entry.actualToAmount) {
      entry.actualToAmount = tokenAmount(entry.actualToAmount, entry.quotedToAmount) ?? keep(entry.actualToAmount);
    }
  }
  return entries;
}

function fromBaseUnits(raw: string, decimals: number): string {
  const digits = raw.padStart(decimals + 1, "0");
  const fraction = decimals > 0 ? digits.slice(-decimals).replace(/0+$/, "") : "";
  const whole = decimals > 0 ? digits.slice(0, -decimals) : digits;
  return fraction ? `${whole}.${fraction}` : whole;
}

/**
 * Swap status reports amounts in the token's base units ("5000000" for 5
 * USDC). Convert to a token amount, and accept the result only when it agrees
 * with what this intent traded. Undefined keeps accounting on hold.
 */
function tokenAmount(value: string, expected: string | undefined, decimals?: number): string | undefined {
  const target = Number(expected);
  if (!(target > 0)) return undefined;
  const agrees = (candidate: string) => {
    const ratio = Number(candidate) / target;
    return ratio > 0.5 && ratio < 2;
  };
  if (agrees(value)) return value;
  if (!/^\d+$/.test(value)) return undefined;
  const scale = decimals ?? Math.round(Math.log10(Number(value) / target));
  if (!(scale > 0 && scale <= 36)) return undefined;
  const converted = fromBaseUnits(value, scale);
  return agrees(converted) ? converted : undefined;
}

/**
 * The token amounts of a fill that an earlier version copied into a strategy
 * ledger in base units, or undefined when the recorded amounts are fine.
 */
export function correctedFill(
  intentId: string | undefined,
  fromAmount: number,
): { fromAmount: number; toAmount: number } | undefined {
  if (!intentId || !(fromAmount > 0)) return undefined;
  const entry = loadJournal().find((candidate) => candidate.id === intentId);
  if (!entry?.actualFromAmount || !entry.actualToAmount) return undefined;
  if (fromAmount / Number(entry.actualFromAmount) < 1000) return undefined;
  return { fromAmount: Number(entry.actualFromAmount), toAmount: Number(entry.actualToAmount) };
}

function saveJournal(entries: ExecutionIntent[]): void {
  writeJsonAtomic(journalFile(), entries);
}

function saveEntry(entry: ExecutionIntent): void {
  const entries = loadJournal();
  const index = entries.findIndex((candidate) => candidate.id === entry.id);
  entry.updatedAt = new Date().toISOString();
  if (index >= 0) entries[index] = entry;
  else entries.push(entry);
  // Never prune unresolved economic intents just to cap file size. Losing an
  // old pending/outcome-unknown idempotency key is worse than a larger local
  // journal because it can turn a retry into a new economic action.
  saveJournal(entries);
}

function sameTerms(a: EconomicTerms, b: EconomicTerms): boolean {
  return (
    a.fromToken.toUpperCase() === b.fromToken.toUpperCase()
    && a.toToken.toUpperCase() === b.toToken.toUpperCase()
    && a.chain.toLowerCase() === b.chain.toLowerCase()
    && a.amount === b.amount
  );
}

function makeIntentId(strategy: string): string {
  const safeStrategy = strategy.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 16) || "trade";
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 10);
  return `fw.${safeStrategy}.${Date.now().toString(36)}.${random}`.slice(0, 64);
}

function currentIntent(strategy: string, actionKey: string): ExecutionIntent | undefined {
  return loadJournal()
    .slice()
    .reverse()
    .find((entry) => (
      entry.strategy === strategy
      && entry.actionKey === actionKey
      && !entry.accountedAt
      && entry.phase !== "failed"
    ));
}

export function getUnaccountedExecution(
  strategy: string,
  actionKey?: string,
): ExecutionIntent | undefined {
  return loadJournal()
    .slice()
    .reverse()
    .find((entry) => (
      entry.strategy === strategy
      && (actionKey === undefined || entry.actionKey === actionKey)
      && !entry.accountedAt
      && entry.phase !== "failed"
    ));
}

export function listExecutionJournal(limit = 25): ExecutionIntent[] {
  return loadJournal().slice(-Math.max(1, limit)).reverse();
}

function saveEntryIfUnchanged(entry: ExecutionIntent): void {
  const current = loadJournal().find((candidate) => candidate.id === entry.id);
  if (current?.updatedAt === entry.updatedAt) saveEntry(entry);
}

/** Poll known swap_ids and approvals without creating quotes or submitting transactions. */
export async function reconcileExecutionJournal(apiKey: string): Promise<ExecutionIntent[]> {
  const entries = loadJournal();
  // This runs without the execution lock so it stays usable beside a stale
  // one. Never write over an intent that a live writer moved on meanwhile.
  for (const entry of entries) {
    if (entry.accountedAt || entry.phase === "failed") continue;
    if (entry.swapId) await reconcileKnownSwap(apiKey, entry, saveEntryIfUnchanged);
    else if (entry.approvalId) await refreshApproval(apiKey, entry, saveEntryIfUnchanged);
  }
  return listExecutionJournal(entries.length || 1);
}

export function markExecutionAccounted(intentId: string): void {
  const entries = loadJournal();
  const entry = entries.find((candidate) => candidate.id === intentId);
  if (!entry) return;
  entry.accountedAt = new Date().toISOString();
  entry.updatedAt = entry.accountedAt;
  saveJournal(entries);
}

function phaseForSwap(status: string, txHash?: string): ExecutionPhase {
  if (isSuccessfulSwapStatus(status)) return "completed";
  if (swapNeedsReview(status, txHash)) return "needs_review";
  if (isFailedSwapStatus(status)) return "failed";
  return "submitted";
}

function applyStatus(entry: ExecutionIntent, status: ManagedSwapStatus): void {
  entry.swapId = status.swapId;
  entry.swapStatus = status.status;
  entry.txHash = status.txHash ?? entry.txHash;
  entry.ambiguousAt = undefined;
  entry.error = status.errorMessage ?? undefined;
  entry.phase = phaseForSwap(status.status, entry.txHash);
  if (status.fromAmount) {
    entry.actualFromAmount = tokenAmount(status.fromAmount, entry.terms.amount, entry.fromDecimals);
  }
  if (status.toAmount) {
    entry.actualToAmount = tokenAmount(status.toAmount, entry.quotedToAmount, entry.toDecimals);
  }
  if (entry.phase === "completed" && status.fromAmount && status.toAmount
    && (!entry.actualFromAmount || !entry.actualToAmount)) {
    entry.error = "The recorded swap amounts do not agree with this trade; accounting is on hold";
  }
}

async function reconcileKnownSwap(
  apiKey: string,
  entry: ExecutionIntent,
  save: (entry: ExecutionIntent) => void = saveEntry,
): Promise<ExecutionIntent> {
  if (!entry.swapId) return entry;
  try {
    const status = await getManagedSwapStatus(apiKey, entry.swapId);
    applyStatus(entry, status);
    save(entry);
  } catch (error) {
    entry.error = `Reconciliation unavailable: ${error instanceof Error ? error.message : String(error)}`;
    save(entry);
  }
  return entry;
}

/**
 * Read the owner's decision. Returns true only when the approval is granted and
 * unused, which also proves that no earlier submission of it went through.
 */
async function refreshApproval(
  apiKey: string,
  entry: ExecutionIntent,
  save: (entry: ExecutionIntent) => void = saveEntry,
): Promise<boolean> {
  if (!entry.approvalId || entry.phase === "needs_review") return false;
  let usable = false;
  try {
    const approval = await getManagedApproval(apiKey, entry.approvalId);
    entry.approvalExpiresAt = approval.expiresAt ?? entry.approvalExpiresAt;
    entry.approvalReason = approval.reason ?? entry.approvalReason;
    // The server keeps reporting a granted approval as approved after it lapses.
    const lapsed = approval.status === "approved"
      && Date.parse(entry.approvalExpiresAt ?? "") <= Date.now();
    const inFlight = Date.now() - Date.parse(entry.approvalSubmittedAt ?? "") < APPROVAL_IN_FLIGHT_MS;
    entry.approvalStatus = lapsed && !inFlight ? "expired" : approval.status;

    if (lapsed && inFlight) {
      entry.phase = "outcome_unknown";
      entry.error = "The approval lapsed right after it was submitted; checking again for a few minutes before closing it";
    } else if (entry.approvalStatus === "consumed") {
      entry.phase = "needs_review";
      entry.error = "The approval was used but no swap ID was received, so the trade may have executed";
    } else if (entry.approvalStatus === "denied" || entry.approvalStatus === "expired") {
      // The approval was never used, but an earlier quote submission of the
      // same intent may still have executed.
      entry.phase = entry.ambiguousAt ? "needs_review" : "failed";
      entry.error = `Approval ${entry.approvalStatus}; ${entry.ambiguousAt
        ? "an earlier submission of this trade may still have executed"
        : "nothing was sent"}`;
    } else {
      entry.phase = "awaiting_approval";
      entry.error = undefined;
      usable = entry.approvalStatus === "approved";
    }
  } catch (error) {
    entry.error = `Approval check unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  save(entry);
  return usable;
}

/** One operator-facing sentence about where an intent stands. */
export function describeExecution(intent: ExecutionIntent): string {
  const swap = intent.swapId ? ` (swap ${intent.swapId})` : "";
  const reason = intent.error ? ` ${intent.error.replace(/\.$/, "")}.` : "";
  switch (intent.phase) {
    case "awaiting_approval":
      return `AWAITING APPROVAL: ${intent.ambiguousAt ? "an earlier submission may have executed" : "nothing has been sent"}. Approval ${intent.approvalId} is ${intent.approvalStatus ?? "pending"}`
        + `${intent.approvalExpiresAt ? ` and expires ${intent.approvalExpiresAt}` : ""}.`
        + ` Once the wallet owner approves it, run the same command with --execute again.${reason}`;
    case "outcome_unknown":
    case "submitting":
      return `OUTCOME UNKNOWN: intent ${intent.id} may have executed. Its idempotency key is kept; do not create a replacement trade.`
        + ` Check your Suwappu swap history, then close it with \`executions --settle\` if it does not resolve by itself.${reason}`;
    case "needs_review":
      return `NEEDS REVIEW: intent ${intent.id}${swap} may have moved funds and cannot be settled automatically.`
        + ` Check your Suwappu swap history and the chain, then close it with \`executions --settle\`.${reason}`;
    case "failed":
      return `NOT EXECUTED: ${intent.error ?? intent.swapStatus ?? "failed"}`;
    case "completed":
      return `COMPLETED${swap}, but its final amounts are not usable yet; accounting stays on hold.${reason}`;
    case "prepared":
      return `NOT SUBMITTED: intent ${intent.id} is saved and will be retried with the same key.${reason}`;
    default:
      return `SUBMITTED: intent ${intent.id}${swap} is ${intent.swapStatus ?? intent.phase}. Not counted as a fill until reconciled.${reason}`;
  }
}

/**
 * Close an intent that cannot settle by itself, on the operator's word.
 *
 * `swapId` links the swap found in history and takes its status from the API.
 * `notExecuted` records that the operator verified no funds moved.
 */
export async function settleExecution(
  apiKey: string,
  intentId: string,
  decision: { swapId: string } | { notExecuted: true },
): Promise<ExecutionIntent> {
  const release = acquireExecutionLock();
  try {
    const entries = loadJournal();
    const entry = entries.find((candidate) => candidate.id === intentId);
    if (!entry) throw new Error(`No intent ${intentId} in the execution journal`);
    if (entry.accountedAt || entry.phase === "completed" || entry.phase === "failed") {
      throw new Error(`Intent ${intentId} is already ${entry.phase}`);
    }

    if ("swapId" in decision) {
      if (entry.swapId && entry.swapId !== decision.swapId) {
        throw new Error(`Intent ${intentId} already belongs to swap ${entry.swapId}`);
      }
      const other = entries.find((candidate) => candidate.id !== intentId && candidate.swapId === decision.swapId);
      if (other) throw new Error(`Swap ${decision.swapId} already belongs to intent ${other.id}`);
      const status = await getManagedSwapStatus(apiKey, decision.swapId);
      const amount = Number(tokenAmount(status.fromAmount ?? "", entry.terms.amount, entry.fromDecimals));
      if (
        status.fromToken?.toUpperCase() !== entry.terms.fromToken.toUpperCase()
        || status.toToken?.toUpperCase() !== entry.terms.toToken.toUpperCase()
        || !(Math.abs(amount / Number(entry.terms.amount) - 1) < 1e-3)
      ) {
        throw new Error(`Swap ${decision.swapId} does not match this trade; nothing was changed`);
      }
      applyStatus(entry, status);
    } else {
      if (entry.swapId) applyStatus(entry, await getManagedSwapStatus(apiKey, entry.swapId));
      const phase = entry.phase as ExecutionPhase;
      if (phase === "completed" || phase === "submitted") {
        saveEntry(entry);
        throw new Error(`Suwappu reports swap ${entry.swapId} as ${entry.swapStatus}; it cannot be marked as not executed`);
      }
      entry.phase = "failed";
      entry.error = "Closed by the operator as not executed";
      entry.settledAt = new Date().toISOString();
    }
    saveEntry(entry);
    return entry;
  } finally {
    release();
  }
}

/**
 * Run or resume one economic intent.
 *
 * The same strategy/action key remains bound to its persisted idempotency key
 * until the caller marks the terminal outcome as accounted. If a previous
 * request has a known swap_id, this function only reconciles it; it never
 * submits another economic action. A trade that needs approval is submitted
 * again only once the approval is granted, after a fresh quote and simulation.
 */
interface RunManagedExecutionArgs {
  apiKey: string;
  strategy: string;
  actionKey: string;
  terms: EconomicTerms;
  getQuote: () => Promise<QuoteForExecution>;
  walletAddress?: string;
  context?: Record<string, string | number | boolean | null>;
}

export async function runManagedExecution(args: RunManagedExecutionArgs): Promise<ExecutionReceipt> {
  const release = acquireExecutionLock();
  try {
    return await runManagedExecutionUnlocked(args);
  } finally {
    release();
  }
}

async function runManagedExecutionUnlocked(args: RunManagedExecutionArgs): Promise<ExecutionReceipt> {
  let intent = currentIntent(args.strategy, args.actionKey);

  if (intent && !sameTerms(intent.terms, args.terms)) {
    throw new Error(
      `Unreconciled ${args.strategy}/${args.actionKey} intent ${intent.id} has different economic terms; reconcile it before creating a new action`,
    );
  }

  if (intent?.phase === "completed") {
    if (intent.swapId && (!intent.actualFromAmount || !intent.actualToAmount)) {
      intent = await reconcileKnownSwap(args.apiKey, intent);
    }
    return { intent };
  }

  if (intent?.swapId) {
    intent = await reconcileKnownSwap(args.apiKey, intent);
    return { intent };
  }

  if (intent?.phase === "needs_review") return { intent };

  const approvalId = intent?.approvalId;
  if (intent && approvalId && !await refreshApproval(args.apiKey, intent)) return { intent };

  if (intent && !approvalId && (intent.phase === "submitting" || intent.phase === "outcome_unknown")) {
    intent.ambiguousAt ??= intent.updatedAt;
  }

  if (!intent) {
    const now = new Date().toISOString();
    intent = {
      id: makeIntentId(args.strategy),
      strategy: args.strategy,
      actionKey: args.actionKey,
      phase: "prepared",
      terms: args.terms,
      context: args.context,
      createdAt: now,
      updatedAt: now,
    };
    saveEntry(intent);
  }

  let quote: QuoteForExecution;
  let simulation: Awaited<ReturnType<typeof simulateManagedSwap>>;
  try {
    quote = await args.getQuote();
    intent.quoteId = quote.id;
    intent.quotedToAmount = quote.toAmount;
    intent.fromDecimals = quote.fromDecimals ?? intent.fromDecimals;
    intent.toDecimals = quote.toDecimals ?? intent.toDecimals;
    saveEntry(intent);
    simulation = await simulateManagedSwap(args.apiKey, quote.id, args.walletAddress);
  } catch (error) {
    intent.error = `Preflight failed before submission: ${error instanceof Error ? error.message : String(error)}`;
    // Nothing has left this process, so a stale decision must not linger and
    // execute on some later run.
    if (!intent.submittedAt && !intent.ambiguousAt && !approvalId) intent.phase = "failed";
    saveEntry(intent);
    throw error;
  }

  if (!simulation.wouldExecute) {
    const warningText = simulation.warnings.length > 0 ? `: ${simulation.warnings.join("; ")}` : "";
    if (intent.ambiguousAt) {
      intent.phase = "outcome_unknown";
      intent.error = `Retry simulation blocked while an earlier submission may have executed${warningText}`;
    } else {
      // A granted approval stays usable until it expires.
      intent.phase = approvalId ? "awaiting_approval" : "failed";
      intent.error = `Simulation blocked execution${warningText}`;
    }
    saveEntry(intent);
    return { intent, simulation };
  }

  // Persist the idempotency key and ambiguous in-flight state before the HTTP
  // request. A crash after this write is safely retried with the same key.
  intent.phase = "submitting";
  intent.submittedAt ??= new Date().toISOString();
  if (approvalId) intent.approvalSubmittedAt = new Date().toISOString();
  intent.error = undefined;
  saveEntry(intent);

  try {
    const swap = await executeManagedSwap(
      args.apiKey,
      approvalId ? { approvalId } : { quoteId: quote.id },
      { idempotencyKey: intent.id },
    );
    if ("approvalId" in swap) {
      intent.phase = "awaiting_approval";
      intent.approvalId = swap.approvalId;
      intent.approvalStatus = "pending";
      intent.approvalReason = swap.reason;
      intent.approvalExpiresAt = swap.expiresAt;
      saveEntry(intent);
      return { intent, simulation };
    }
    intent.swapId = swap.swapId;
    intent.swapStatus = swap.status;
    intent.txHash = swap.txHash;
    intent.ambiguousAt = undefined;
    intent.phase = phaseForSwap(swap.status, swap.txHash);
    saveEntry(intent);

    // A terminal execute response still benefits from the status record because
    // it carries final from/to amounts. Never invent a fill from a quote.
    if (intent.phase === "completed") {
      intent = await reconcileKnownSwap(args.apiKey, intent);
    }
  } catch (error) {
    const failure = error instanceof ManagedSwapRequestError ? error.failure : "unknown";
    const message = error instanceof Error ? error.message : String(error);
    if (failure === "unknown") {
      intent.phase = "outcome_unknown";
      // For an approved trade, the approval itself later shows whether it ran.
      if (!approvalId) intent.ambiguousAt ??= new Date().toISOString();
    } else if (approvalId) {
      // This request was refused, for example because the price is below the
      // approved minimum. The approval decides what happens next: unused keeps
      // the intent, lapsed closes it, and used needs a person, because an
      // earlier submission of it may have gone through.
      intent.phase = "awaiting_approval";
      await refreshApproval(args.apiKey, intent, () => {});
    } else if (intent.ambiguousAt) {
      // This refusal says nothing about the earlier submission.
      intent.phase = "outcome_unknown";
    } else {
      intent.phase = failure === "retry_same_key" ? "prepared" : "failed";
    }
    intent.error = message;
    saveEntry(intent);
  }

  return { intent, simulation };
}
