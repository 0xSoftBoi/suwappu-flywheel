# Changelog

## 2.1.0 — 2026-12-25

### Money safety

- treat HTTP 400 without `success: false` from managed execution as outcome-unknown; the API reports unconfirmed broadcasts that way, and Flywheel used to record them as failed and could trade again;
- keep an intent open when a retry is refused but its first submission may have executed;
- hold swaps reported as `unknown`, or failed with a transaction hash, in a new `needs_review` phase;
- convert swap amounts from base units before accounting, and correct DCA, grid and learning rows that earlier versions stored unconverted;
- skip the action when a price is missing; it was read as 0, which could trip every trailing grid sell and log a full drawdown;
- check the USDC balance of the managed wallet, not of the watched `WALLET_ADDRESS`, before a live buy;
- discard a decision whose quote or simulation request fails instead of executing it on a later run;
- drop trailing stops that a base-unit ledger activated; the first live run after upgrading would have sold most of the ETH at any price;
- keep a lapsed approval open for five minutes after it was submitted, because that submission may still execute.

### Added

- approvals: save `approval_id` on HTTP 202, follow the decision, and submit only once it is approved;
- `executions --settle <intent-id>` with `--swap-id` or `--not-executed` closes an intent that cannot settle by itself;
- show the API's own message when prediction markets are not available in a region.

### Changed

- **live commands now require `SUWAPPU_MANAGED_WALLET_ADDRESS`**, verified against the API key; without it the API refuses every managed swap;
- a live DCA run finishes an earlier unfinished buy with its original terms instead of failing when today's amount differs;
- prices, quotes and SDK calls follow `SUWAPPU_API_URL`; some were fixed to production;
- move to Bun 1.4.5, TypeScript 7.1.2 and commander 15.1.0, and point Dependabot at the Bun lockfile.

### Fixed

- `--interval`, `--limit` and `--chain` used their default as the number base, so `watch --interval 300` scanned without a pause and `--limit 50` returned 100;
- a scalper stopped while it checked a trade left its execution lock behind and could not trade after a restart;
- lending markets without a reported supply, the TUI's utilization figure (100 times too high), and the CLI's reported version.

### Repository

- Add a contributor release contract that makes managed-execution, idempotency, reconciliation, accounting, and strategy-evidence invariants explicit.

## 2.0.0 — 2026-08-07

### Enterprise operating contract

- make authoritative JSON state fail closed on corruption and persist via fsync + atomic rename;
- add a fail-closed local managed-execution writer lock so overlapping live processes cannot submit concurrently;
- preserve `/data` across disposable Compose containers and run the image as non-root;
- add bounded managed REST operations and opt-in metadata-only API events;
- classify managed HTTP 408, transport, 5xx, and malformed-success submissions as outcome-unknown;
- add an operator runbook, dependency audit, build/CLI/container release gates, and CodeQL.

### Evaluation correctness

- continue DCA reward maturation through 15m, 1h, and 24h observations instead of freezing after the first score;
- calculate Kelly/strategy attribution from later observed outcomes rather than entry-price quote discrepancy;
- stop inserting a synthetic DCA return at fill time and rebuild the rolling evaluation window from observed outcomes;
- track worst observed portfolio drawdown separately from current drawdown and report the current drawdown age honestly;
- correct the one-observation parametric VaR loss calculation;
- remove the scalper's hard-coded approximate balance; percentage sizing now requires `SUWAPPU_SCALPER_USDC_BUDGET`.

### Breaking data/report changes

- Flywheel state migrates in memory from version 1 to version 2 on load and is written as v2 on the next save;
- portfolio reports rename `maxDrawdown` to `maxObservedDrawdown`, `maxDrawdownDuration` to `currentDrawdownDurationDays`, and strategy attribution `totalPnL` to `cumulativeReturn` because the prior names overstated what those values represented.
