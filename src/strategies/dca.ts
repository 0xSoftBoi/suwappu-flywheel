import type { SuwappuClient } from "@suwappu/sdk";
import { join } from "path";
import { homedir } from "os";
import { log, formatUsd, logJson } from "../utils.js";
import {
  correctedFill,
  describeExecution,
  getUnaccountedExecution,
  markExecutionAccounted,
  runManagedExecution,
  type EconomicTerms,
  type ExecutionPhase,
} from "../execution.js";
import { readJsonFile, writeJsonAtomic } from "../storage.js";
import { getManagedQuote, getTokenPriceUsd, requireManagedWallet } from "../suwappu.js";

function historyDir(): string {
  return process.env.SUWAPPU_FLYWHEEL_STATE_DIR ?? join(homedir(), ".suwappu-flywheel");
}

function historyFile(): string {
  return join(historyDir(), "dca-history.json");
}

export interface HistoryEntry {
  timestamp: string;
  token: string;
  amount: string;
  price: number;
  toAmount: string;
  chain: string;
  fearIndex?: number;
  multiplier?: number;
  executionStatus?: "completed" | "confirmed";
  intentId?: string;
  quoteId?: string;
  swapId?: string;
  txHash?: string;
}

function loadHistory(): HistoryEntry[] {
  const history = readJsonFile<HistoryEntry[]>(historyFile(), () => [], Array.isArray);
  // Versions before 2.1 could record a fill in base units.
  for (const entry of history) {
    const fill = correctedFill(entry.intentId, Number(entry.amount));
    if (!fill) continue;
    entry.amount = String(fill.fromAmount);
    entry.toAmount = String(fill.toAmount);
  }
  return history;
}

function saveHistory(entries: HistoryEntry[]) {
  writeJsonAtomic(historyFile(), entries);
}

export function getDCAHistory(): HistoryEntry[] {
  return loadHistory();
}

/** Legacy history was written at submission time, so only new verified rows are accounting-safe. */
export function isConfirmedDCAHistory(entry: HistoryEntry): boolean {
  return entry.executionStatus === "completed" || entry.executionStatus === "confirmed";
}

/** Check USDC balance on-chain via Base RPC */
export async function getUSDCBalance(walletAddress: string): Promise<number> {
  const USDC = "833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const addr = walletAddress.replace("0x", "");
  const data = `0x70a08231000000000000000000000000${addr}`;
  try {
    const res = await fetch("https://mainnet.base.org", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1,
        method: "eth_call",
        params: [{ to: `0x${USDC}`, data }, "latest"],
      }),
    });
    const json = await res.json() as { result: string };
    const balance = parseInt(json.result, 16) / 1e6; // USDC has 6 decimals
    return Number.isFinite(balance) ? balance : -1; // an RPC error body has no result
  } catch {
    return -1; // error — don't block on RPC failure
  }
}

/** Check ETH balance on-chain */
export async function getETHBalance(walletAddress: string): Promise<number> {
  try {
    const res = await fetch("https://mainnet.base.org", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1,
        method: "eth_getBalance",
        params: [walletAddress, "latest"],
      }),
    });
    const json = await res.json() as { result: string };
    const balance = parseInt(json.result, 16) / 1e18;
    return Number.isFinite(balance) ? balance : -1;
  } catch {
    return -1;
  }
}

interface DCAResult {
  token: string;
  price: number;
  amount: string;
  chain: string;
  quoteId?: string;
  toAmount?: string;
  executed: boolean;
  submitted?: boolean;
  phase?: ExecutionPhase;
  /** Where an unfinished live intent stands, for display. */
  note?: string;
  dryRun: boolean;
  skipped?: boolean;
  skipReason?: string;
  swapId?: string;
  swapStatus?: string;
  txHash?: string;
  intentId?: string;
}

export async function executeDCA(
  client: SuwappuClient,
  opts: {
    token?: string;
    amount?: string;
    chain?: string;
    dryRun?: boolean;
    json?: boolean;
  }
): Promise<DCAResult> {
  const dryRun = opts.dryRun ?? true;
  const apiKey = process.env.SUWAPPU_API_KEY ?? "";

  // An unfinished live buy keeps its own terms. Sizing changes from run to run,
  // so finish that buy instead of comparing it with today's amount.
  if (!dryRun) {
    const pending = getUnaccountedExecution("dca", "buy");
    if (pending) {
      if (!opts.json) {
        log("dca", `Resuming intent ${pending.id}: ${pending.terms.amount} ${pending.terms.fromToken} → ${pending.terms.toToken} on ${pending.terms.chain}`);
      }
      const capReason = pending.swapId ? undefined : liveCapReason(Number(pending.terms.amount));
      if (capReason) {
        if (!opts.json) log("dca", `Skipped: ${capReason}`);
        return {
          token: pending.terms.toToken, price: 0, amount: pending.terms.amount, chain: pending.terms.chain,
          executed: false, dryRun, skipped: true, skipReason: capReason,
        };
      }
      const resumed = await runLiveBuy(apiKey, pending.terms, 0, opts.json);
      // A lapsed approval proves nothing was sent, so today's buy may go ahead.
      if (!(resumed.phase === "failed" && resumed.approvalExpired)) return resumed;
    }
  }

  const token = opts.token ?? "ETH";
  const amount = opts.amount ?? "5";
  const chain = opts.chain ?? "base";
  const numericAmount = Number(amount);

  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    const reason = `DCA amount must be greater than 0 (received ${amount})`;
    if (!opts.json) log("dca", `Skipped: ${reason}`);
    return {
      token, price: 0, amount, chain,
      executed: false, dryRun,
      skipped: true, skipReason: reason,
    };
  }

  const capReason = dryRun ? undefined : liveCapReason(numericAmount);
  if (capReason) {
    if (!opts.json) log("dca", `Skipped: ${capReason}`);
    return {
      token, price: 0, amount, chain,
      executed: false, dryRun: false,
      skipped: true, skipReason: capReason,
    };
  }

  // Check the USDC balance of the wallet that will trade. The RPC is Base only.
  const walletAddress = dryRun ? "" : await requireManagedWallet(apiKey);
  if (walletAddress && chain.toLowerCase() === "base") {
    const usdcBal = await getUSDCBalance(walletAddress);
    if (usdcBal >= 0 && usdcBal < numericAmount) {
      const reason = usdcBal < 10
        ? `USDC balance too low ($${usdcBal.toFixed(2)}) — DCA paused`
        : `Insufficient USDC ($${usdcBal.toFixed(2)}) for $${amount} trade`;
      if (!opts.json) log("dca", `⚠️  ${reason}`);
      return {
        token, price: 0, amount, chain,
        executed: false, dryRun: false,
        skipped: true, skipReason: reason,
      };
    }
  }

  // Get current price
  const currentPrice = await getTokenPriceUsd(apiKey, token);
  if (currentPrice === undefined && !dryRun) {
    const reason = `No current ${token} price; not buying without one`;
    if (!opts.json) log("dca", `Skipped: ${reason}`);
    return {
      token, price: 0, amount, chain,
      executed: false, dryRun: false,
      skipped: true, skipReason: reason,
    };
  }
  const price = currentPrice ?? 0;

  if (!opts.json) log("dca", currentPrice === undefined ? `${token}: price unavailable` : `${token}: ${formatUsd(price)}`);
  if (!dryRun) return runLiveBuy(apiKey, { fromToken: "USDC", toToken: token, amount, chain }, price, opts.json);

  const result: DCAResult = {
    token, price, amount, chain,
    executed: false,
    dryRun,
  };

  const quote = await client.getQuote("USDC", token, numericAmount, chain);
  result.quoteId = quote.id;
  result.toAmount = quote.toAmount;
  if (opts.json) {
    logJson({ strategy: "dca", action: "dry_run", ...result });
  } else {
    log("dca", `DRY RUN: Would buy ${amount} USDC → ${quote.toAmount} ${token} on ${chain}`);
    log("dca", `  Rate: ${price > 0 ? `1 ${token} = ${formatUsd(price)}` : "unavailable"} | Via: ${quote.dex || "auto"}`);
  }
  return result;
}

function liveCapReason(amount: number): string | undefined {
  const maxTradeUsd = Number(process.env.SUWAPPU_MAX_TRADE_USD ?? "1000");
  if (!Number.isFinite(maxTradeUsd) || maxTradeUsd <= 0) {
    return "SUWAPPU_MAX_TRADE_USD must be a positive number for live DCA";
  }
  if (amount > maxTradeUsd) {
    return `DCA amount ${amount} exceeds live cap ${maxTradeUsd}; change SUWAPPU_MAX_TRADE_USD deliberately to raise it`;
  }
  return undefined;
}

/** Submit or resume one live buy, and account it only once it is confirmed. */
async function runLiveBuy(
  apiKey: string,
  terms: EconomicTerms,
  price: number,
  json?: boolean,
): Promise<DCAResult & { approvalExpired?: boolean }> {
  const receipt = await runManagedExecution({
    apiKey,
    strategy: "dca",
    actionKey: "buy",
    terms,
    getQuote: () => getManagedQuote(apiKey, terms),
    walletAddress: process.env.SUWAPPU_MANAGED_WALLET_ADDRESS,
    context: { price, decisionAt: new Date().toISOString() },
  });
  const intent = receipt.intent;
  const result: DCAResult = {
    token: terms.toToken,
    price: typeof intent.context?.price === "number" ? intent.context.price : price,
    amount: terms.amount,
    chain: terms.chain,
    executed: false,
    dryRun: false,
    intentId: intent.id,
    quoteId: intent.quoteId,
    toAmount: intent.actualToAmount ?? intent.quotedToAmount,
    swapId: intent.swapId,
    swapStatus: intent.swapStatus ?? intent.phase,
    txHash: intent.txHash,
    submitted: ["submitting", "submitted", "outcome_unknown", "needs_review"].includes(intent.phase),
    phase: intent.phase,
  };

  // Accounting and learning only consume a reconciled terminal success with a
  // final amount from the status record. A quote amount is never a fill.
  if (intent.phase === "completed" && intent.actualFromAmount && intent.actualToAmount) {
    result.executed = true;
    const history = loadHistory();
    if (!history.some((entry) => entry.intentId === intent.id)) {
      history.push({
        timestamp: typeof intent.context?.decisionAt === "string" ? intent.context.decisionAt : intent.createdAt,
        token: terms.toToken,
        amount: intent.actualFromAmount,
        price: result.price,
        toAmount: intent.actualToAmount,
        chain: terms.chain,
        executionStatus: "completed",
        intentId: intent.id,
        quoteId: intent.quoteId,
        swapId: intent.swapId,
        txHash: intent.txHash,
      });
      saveHistory(history);
    }
    markExecutionAccounted(intent.id);
  } else {
    result.note = describeExecution(intent);
  }

  if (json) {
    logJson({
      strategy: "dca",
      action: result.executed ? "confirmed" : intent.phase,
      simulation: receipt.simulation,
      error: intent.error,
      ...(intent.approvalId ? {
        approvalId: intent.approvalId,
        approvalStatus: intent.approvalStatus,
        approvalExpiresAt: intent.approvalExpiresAt,
      } : {}),
      ...result,
    });
  } else if (result.executed) {
    log("dca", `CONFIRMED: ${intent.actualFromAmount} ${terms.fromToken} → ${intent.actualToAmount} ${terms.toToken} | Swap ${intent.swapId}`);
    if (intent.txHash) log("dca", `  TX: ${intent.txHash}`);
  } else {
    log("dca", result.note ?? intent.phase);
  }
  return { ...result, approvalExpired: intent.approvalStatus === "expired" };
}

/** Fetch Fear & Greed Index (free API) */
export async function getFearIndex(): Promise<{ value: number; classification: string }> {
  try {
    const res = await fetch("https://api.alternative.me/fng/?limit=1");
    const data = await res.json() as { data: Array<{ value: string; value_classification: string }> };
    return {
      value: parseInt(data.data[0].value),
      classification: data.data[0].value_classification,
    };
  } catch {
    return { value: 50, classification: "Neutral" };
  }
}

/** Calculate DCA multiplier based on Fear & Greed Index */
export function fearMultiplier(fearValue: number): number {
  if (fearValue <= 10) return 4.0;
  if (fearValue <= 25) return 2.0;
  if (fearValue <= 50) return 1.0;
  if (fearValue <= 75) return 0.5;
  return 0.25;
}
