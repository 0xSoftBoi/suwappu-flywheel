import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ExecutionLockError, listExecutionJournal, runManagedExecution } from "../src/execution";
import { StateFileError } from "../src/storage";
import { checkGrid } from "../src/strategies/grid";
import { operationTimeoutMs, simulateManagedSwap } from "../src/suwappu";

const originalFetch = globalThis.fetch;
let testStateDir = "";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  testStateDir = mkdtempSync(join(tmpdir(), "suwappu-flywheel-test-"));
  process.env.SUWAPPU_FLYWHEEL_STATE_DIR = testStateDir;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.SUWAPPU_FLYWHEEL_STATE_DIR;
  delete process.env.SUWAPPU_OPERATION_TIMEOUT_MS;
  delete process.env.SUWAPPU_API_EVENTS;
  rmSync(testStateDir, { recursive: true, force: true });
});

describe("durable managed execution", () => {
  it("reuses the same idempotency key after an outcome-unknown network error", async () => {
    let executeCalls = 0;
    let quoteCalls = 0;
    const idempotencyKeys: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/swap/simulate")) {
        return jsonResponse({ success: true, would_execute: true, quote_id: `q${quoteCalls}` });
      }
      if (url.endsWith("/swap/execute")) {
        executeCalls++;
        const headers = new Headers(init?.headers);
        idempotencyKeys.push(headers.get("Idempotency-Key") ?? "");
        if (executeCalls === 1) throw new TypeError("connection reset after request");
        return jsonResponse({ swap_id: 42, status: "pending", tx_hash: null });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    const run = () => runManagedExecution({
      apiKey: "test-key",
      strategy: "dca",
      actionKey: "buy",
      terms: { fromToken: "USDC", toToken: "ETH", amount: "5", chain: "base" },
      getQuote: async () => {
        quoteCalls++;
        return { id: `q${quoteCalls}`, toAmount: "0.002" };
      },
    });

    const first = await run();
    expect(first.intent.phase).toBe("outcome_unknown");
    const second = await run();
    expect(second.intent.phase).toBe("submitted");
    expect(second.intent.id).toBe(first.intent.id);
    expect(idempotencyKeys).toHaveLength(2);
    expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);
  });

  it("polls a known swap instead of submitting a second economic action", async () => {
    let executeCalls = 0;
    let quoteCalls = 0;
    let statusCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/swap/simulate")) {
        return jsonResponse({ success: true, would_execute: true, quote_id: "q1" });
      }
      if (url.endsWith("/swap/execute")) {
        executeCalls++;
        return jsonResponse({ swap_id: 7, status: "pending", tx_hash: null });
      }
      if (url.endsWith("/swap/status/7")) {
        statusCalls++;
        return jsonResponse({
          swap_id: 7,
          status: "pending",
          from_amount: "5",
          to_amount: null,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    const run = () => runManagedExecution({
      apiKey: "test-key",
      strategy: "grid",
      actionKey: "level.0",
      terms: { fromToken: "ETH", toToken: "USDC", amount: "0.002", chain: "base" },
      getQuote: async () => {
        quoteCalls++;
        return { id: "q1", toAmount: "5" };
      },
    });

    await run();
    const reconciled = await run();
    expect(reconciled.intent.phase).toBe("submitted");
    expect(executeCalls).toBe(1);
    expect(quoteCalls).toBe(1);
    expect(statusCalls).toBe(1);
  });

  it("exposes reconciled amounts only after terminal success", async () => {
    let status = "pending";

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/swap/simulate")) {
        return jsonResponse({ success: true, would_execute: true, quote_id: "q-final" });
      }
      if (url.endsWith("/swap/execute")) {
        return jsonResponse({ swap_id: 99, status: "pending", tx_hash: null });
      }
      if (url.endsWith("/swap/status/99")) {
        return jsonResponse({
          swap_id: 99,
          status,
          tx_hash: status === "completed" ? "0xabc" : null,
          from_amount: "5",
          to_amount: status === "completed" ? "0.0021" : null,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    const run = () => runManagedExecution({
      apiKey: "test-key",
      strategy: "dca",
      actionKey: "buy",
      terms: { fromToken: "USDC", toToken: "ETH", amount: "5", chain: "base" },
      getQuote: async () => ({ id: "q-final", toAmount: "0.0022" }),
    });

    const submitted = await run();
    expect(submitted.intent.phase).toBe("submitted");
    expect(submitted.intent.actualToAmount).toBeUndefined();

    status = "completed";
    const completed = await run();
    expect(completed.intent.phase).toBe("completed");
    expect(completed.intent.actualToAmount).toBe("0.0021");
    expect(completed.intent.quotedToAmount).toBe("0.0022");
  });

  it("treats an HTTP 408 during managed submission as outcome-unknown", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/swap/simulate")) {
        return jsonResponse({ quote_id: "q-timeout", would_execute: true, warnings: [], checks: [] });
      }
      if (url.endsWith("/swap/execute")) {
        return jsonResponse({ error: "request timeout" }, 408);
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    const result = await runManagedExecution({
      apiKey: "test-key",
      strategy: "dca",
      actionKey: "buy",
      terms: { fromToken: "USDC", toToken: "ETH", amount: "5", chain: "base" },
      getQuote: async () => ({ id: "q-timeout", toAmount: "0.002" }),
    });

    expect(result.intent.phase).toBe("outcome_unknown");
  });

  const usdcBuy = (getQuote = async () => ({ id: "q", toAmount: "0.002" })) => runManagedExecution({
    apiKey: "test-key",
    strategy: "dca",
    actionKey: "buy",
    terms: { fromToken: "USDC", toToken: "ETH", amount: "5", chain: "base" },
    getQuote,
  });

  it("keeps one key when a 400 may hide a broadcast and the retry is refused", async () => {
    const answers: Array<[unknown, number]> = [
      [{ error: "Validation Error", message: "Swap broadcast outcome unknown" }, 400],
      [{ success: false, error: "blocked", error_code: "POLICY_VIOLATION" }, 403],
      [{ success: true, swap_id: 5, status: "submitted", tx_hash: null }, 200],
    ];
    const keys: Array<string | null> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/swap/simulate")) return jsonResponse({ quote_id: "q", would_execute: true });
      keys.push(new Headers(init?.headers).get("Idempotency-Key"));
      return jsonResponse(...answers[keys.length - 1]);
    }) as typeof fetch;

    expect((await usdcBuy()).intent.phase).toBe("outcome_unknown");
    expect((await usdcBuy()).intent.phase).toBe("outcome_unknown");
    expect((await usdcBuy()).intent.phase).toBe("submitted");
    expect(new Set(keys).size).toBe(1);
    expect(listExecutionJournal()).toHaveLength(1);
  });

  it("does not close a lapsed approval whose submission lost its answer", async () => {
    let expiresAt = new Date(Date.now() + 60_000).toISOString();
    let approval = "pending";
    const bodies: unknown[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/swap/simulate")) return jsonResponse({ quote_id: "q", would_execute: true });
      if (url.endsWith("/approvals/ap1")) {
        return jsonResponse({ success: true, approval_id: "ap1", status: approval, expires_at: expiresAt });
      }
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 2) throw new TypeError("connection reset after request");
      return jsonResponse({ success: false, status: "pending", approval_id: "ap1", expires_at: expiresAt }, 202);
    }) as typeof fetch;

    expect((await usdcBuy()).intent.phase).toBe("awaiting_approval");
    expect((await usdcBuy()).intent.phase).toBe("awaiting_approval");
    approval = "approved";
    expect((await usdcBuy()).intent.phase).toBe("outcome_unknown");
    expiresAt = new Date(Date.now() - 1000).toISOString();
    expect((await usdcBuy()).intent.phase).toBe("outcome_unknown");
    approval = "consumed";
    expect((await usdcBuy()).intent.phase).toBe("needs_review");
    expect(bodies).toEqual([{ quote_id: "q" }, { approval_id: "ap1" }]);
  });

  it("converts base-unit swap amounts before they reach accounting", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/swap/simulate")) return jsonResponse({ quote_id: "q", would_execute: true });
      if (url.endsWith("/swap/execute")) return jsonResponse({ swap_id: 8, status: "completed", tx_hash: "0xabc" });
      return jsonResponse({
        swap_id: 8, status: "completed", tx_hash: "0xabc", from_amount: "5000000", to_amount: "2100000000000000",
      });
    }) as typeof fetch;

    const { intent } = await usdcBuy();
    expect(intent.actualFromAmount).toBe("5");
    expect(intent.actualToAmount).toBe("0.0021");
  });

  it("does not sell on a trailing stop that an old base-unit ledger activated", async () => {
    const at = "2026-10-01T00:00:00.000Z";
    const save = (name: string, value: unknown) => writeFileSync(join(testStateDir, name), JSON.stringify(value));
    save("execution-journal.json", [{
      id: "fw.dca.old", strategy: "dca", actionKey: "buy", phase: "completed", swapId: "1",
      terms: { fromToken: "USDC", toToken: "ETH", amount: "50", chain: "base" }, quotedToAmount: "0.014285",
      actualFromAmount: "50000000", actualToAmount: "14285714285714285", createdAt: at, updatedAt: at, accountedAt: at,
    }]);
    save("dca-history.json", [{
      timestamp: at, token: "ETH", amount: "50000000", price: 3500, toAmount: "14285714285714285", chain: "base",
      executionStatus: "completed", intentId: "fw.dca.old",
    }]);
    save("grid-state.json", {
      avgEntryPrice: 3.5e-9, totalEthHeld: 14285714285714285, totalUsdcSpent: 50000000, lastATRPct: 2, sells: [], totalProfit: 0,
      levels: [0.25, 0.25, 0.5].map((sellPct) => ({
        pctAboveEntry: 0.02, sellPct, triggered: false, trailingActive: true, highWatermark: 3500, callbackPct: 0.015, activatedAt: at,
      })),
    });
    globalThis.fetch = (async (input: string | URL | Request) => {
      if (String(input).includes("/v1/agent/prices")) return jsonResponse({ prices: { ETH: { usd: 3300 } } });
      return jsonResponse({}, 500);
    }) as typeof fetch;

    const result = await checkGrid({ execute: true, json: true });
    expect(result.avgEntry).toBeCloseTo(3500, 0);
    expect(result.levelsToTrigger).toEqual([]);
    expect(readFileSync(join(testStateDir, "grid-state.json"), "utf-8")).not.toContain('"trailingActive": true');
  });

  it("fails closed instead of replacing a corrupt execution journal", () => {
    writeFileSync(join(testStateDir, "execution-journal.json"), "{not-json", "utf-8");
    expect(() => listExecutionJournal()).toThrow(StateFileError);
  });

  it("refuses a second live writer when the execution lock already exists", async () => {
    writeFileSync(join(testStateDir, "execution.lock"), "owned-by-another-writer", "utf-8");
    await expect(runManagedExecution({
      apiKey: "test-key",
      strategy: "dca",
      actionKey: "buy",
      terms: { fromToken: "USDC", toToken: "ETH", amount: "5", chain: "base" },
      getQuote: async () => ({ id: "q-never", toAmount: "0.002" }),
    })).rejects.toBeInstanceOf(ExecutionLockError);
  });

  it("fails invalid managed-operation deadline configuration closed", () => {
    process.env.SUWAPPU_OPERATION_TIMEOUT_MS = "not-a-number";
    expect(() => operationTimeoutMs()).toThrow(/between 100 and 30000/);
  });

  it("keeps optional managed API events free of financial identifiers and secrets", async () => {
    process.env.SUWAPPU_API_EVENTS = "1";
    const messages: string[] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => messages.push(args.map(String).join(" "));
    globalThis.fetch = (async () => jsonResponse({
      quote_id: "secret-quote-id",
      would_execute: true,
      warnings: [],
      checks: [],
    })) as unknown as typeof fetch;

    try {
      await simulateManagedSwap("secret-api-key", "secret-quote-id", "0xsecret-wallet");
    } finally {
      console.error = originalConsoleError;
    }

    const output = messages.join("\n");
    expect(output).toContain('"operation":"simulate_swap"');
    expect(output).not.toContain("secret-api-key");
    expect(output).not.toContain("secret-quote-id");
    expect(output).not.toContain("0xsecret-wallet");
  });
});
