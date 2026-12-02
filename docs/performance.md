# Performance budgets (local runner)

Phase **17.04**. These are **measured local-machine budgets**, not claims of production-scale or hosted parity. There is no hosted platform (ADR-0004); hosted wording in 17.x is N/A.

## How to run

```bash
pnpm build   # benches import built package entry points
pnpm bench
```

`pnpm bench` is **not** part of `pnpm gate`. Thresholds below are intentionally generous so a heavily loaded developer machine still passes.

## Fixture scale

| Area                | Fixture                                                 |
| ------------------- | ------------------------------------------------------- |
| Pagination          | 500 customer rows, keyset pages of 25                   |
| Cross-db batch      | 50-id `IN` lookup against a notes database              |
| Adapter translation | `consumerVersion` pin on findMany (same schema)         |
| UI mount/action     | Session-authenticated `/api/ui/views` + `/api/ui/mount` |
| Startup             | Cold `startRunner` on a fresh workspace                 |
| Queue throughput    | 20× `events.tickOnce()` on an idle queue                |

## Thresholds (milliseconds)

| Metric               | Budget (ms) | Notes                                         |
| -------------------- | ----------: | --------------------------------------------- |
| `startup`            |      15_000 | Includes control DB open + listen             |
| `pagination`         |       8_000 | All pages through the HTTP data gateway       |
| `crossDbBatch`       |       8_000 | Single batched findMany                       |
| `adapterTranslation` |       8_000 | Gateway path with consumerVersion             |
| `uiMountAction`      |      12_000 | Expect 4xx without installed UI; latency only |
| `queueThroughput`    |      10_000 | Idle ticks (dispatch loop overhead)           |

Re-measure on the release OS matrix (17.01) before tightening numbers. Do not advertise “production parity” from these figures alone.

## SDK Worker bundle size (deferred)

`pnpm check:sdk-consumer` builds a portable Worker-style bundle (~856 KiB) dominated by Zod 4 +
semver. Migrating contracts/SDK schemas to `zod/mini` was evaluated (2026-12-02) and **deferred**:
~74 packages import `zod`, and a mid-release rewrite risks handshake/schema regressions. Track as a
pre-1.0 size pass; do not claim a slim Worker footprint until that lands.
