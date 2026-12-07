# FRANK production telemetry — 7 December 2026

## What this measurement covers

The fixed window is **6 December 2026 11:00 UTC through 7 December 2026 11:00 UTC**, exactly 24 hours (12:00–12:00 in Copenhagen). The source is the authenticated Cloudflare Observability dashboard, filtered to the `frank-forecast` service. Aggregates were read from Visualizations, not counted from a paginated Events list. The final 24-hour aggregate queries showed no incomplete-results warning.

This is a measurement of the deployed Worker, **api2-model60**. The local working tree already contains an uncommitted model61 change from the earlier audit; these are not measurements of that unpublished code. No deployment, configuration mutation, DMI load test, or provider retry experiment was performed during this telemetry review.

A broader retained-week query warned that results might be incomplete due to volume. Its counts are deliberately excluded. Historical August and September traffic cannot be reconstructed from today's retained logs. No previously exported history was available in this review.

## In plain language

The minute-by-minute scheduler is working. It visited each of the five locations 288 times. Most ticks needed no upstream request. Busy DMI responses occurred, but they were a small part of this sample, not a continuous outage.

There are two qualifications. First, four heartbeat updates reported deadline errors while the scheduled invocation still finished successfully. A successful invocation therefore does not mean every operation inside it succeeded. Second, some invocations used more CPU than the Free plan's nominal allowance. The observed executions survived, but that is not a reason to double or quadruple the work per tick.

## Scheduler and actual request starts

| Location ID | Completed ticks | Sum of counted outbound fetch starts | Most in one tick | Longest tick |
|---|---:|---:|---:|---:|
| `horsens` | 288 | 144 | 6 | 16.872 s |
| `vejle` | 288 | 148 | 5 | 31.712 s |
| `kolding` | 288 | 148 | 6 | 31.607 s |
| `aarhus` — South | 288 | 146 | 5 | 23.727 s |
| `aarhus-north` | 288 | 156 | 9 | 42.920 s |
| **Total** | **1,440** | **742** | **9** | **42.920 s** |

The application's counter measures fetch starts through `worker/execution.ts`, not necessarily a request received by the provider's origin. Caching can affect origin traffic; redirects can consume additional platform subrequests. It is the broader measure of application activity here because it includes warning requests that do not emit `upstream_attempt`.

| `cron_tick_completed.outcome` | Ticks | Most subrequests | Longest duration |
|---|---:|---:|---:|
| `healthy-no-probe` | 1,104 | 0 | 6.472 s |
| `contacted` | 336 | 9 | 42.920 s |

This refutes the proposition that every fresh, healthy tick always consumes about 42 seconds in this sample. The longest work was on the contacted path. It does **not** identify which individual upstream stage occupied the longest invocation; that requires correlating its attempt durations and event identity.

`contacted` means at least one required provider was successfully contacted, including a MET revalidation. It does not mean every source advanced, the assembled forecast was written, or no source was degraded. See `_refreshForecastCache` in `worker/index.ts` and the outcome reporting in `scheduled`.

## DMI and MET responses

Filter: `event = upstream_attempt` and `requestStarted = true`.

| Provider | `ok` | `not-modified` | `http-429` | `timeout` | Total |
|---|---:|---:|---:|---:|---:|
| Marine / DMI | 278 | 0 | 12 | 2 | 292 |
| Weather / MET | 197 | 28 | 0 | 0 | 225 |
| **Total** | **475** | **28** | **12** | **2** | **517** |

No other outcomes appeared in this filtered sample. `ok` is a transport result; it is not proof that subsequent parsing and completeness checks accepted the marine response. MET's 28 not-modified responses are successful revalidations rather than failed downloads.

The **517 is not the total number of outbound requests**. `fetchWarnings` in `worker/providers.ts` uses `fetchWithTimeout` directly for the feed and CAP details. Those calls increment the event counter but do not emit the same provider-attempt event.

There is also a scope difference: the 742 total comes from completed cron ticks, while this attempt query covers all invocations of the service, including an authenticated warm if one occurred. Tick completion and individual attempt timestamps can straddle the interval boundary. Do not subtract these counts and label the remainder as an exact warning-request count. A strict reconciliation would filter the attempts to the same scheduled invocation IDs. Warning response outcomes remain unmeasured by this query.

## KV writes

These are successful writes reported after the put resolved, through `putKvWithLog`.

| Category | Successful writes |
|---|---:|
| `heartbeat-cadence` | 239 |
| `assembled-forecast` | 225 |
| `raw-met` | 197 |
| `raw-marine` | 40 |
| `dmi-run-manifest` | 12 |
| **Total** | **713** |

No `heartbeat-anomaly`, `failure-state`, or `initialization-marker` success events appeared in this window. That is not equivalent to zero degraded-source episodes: the state can already exist, be throttled, recover inside a tick, or fail to persist. Counting episodes needs state transitions, not a sum of provider failures or writes.

The Free KV allowance is **1,000 writes per account per day**. The measured 713 is 71.3% of that quantity, but this is a rolling 11:00–11:00 window, not the account's billing-day counter. Other Workers, manual operations, and deployment warming can also spend the account's allowance. Do not interpret the difference as exactly 287 writes remaining, or extrapolate a guaranteed city ceiling from this one day. [Cloudflare KV limits](https://developers.cloudflare.com/kv/platform/limits/)

## CPU and failures hidden by an overall successful outcome

On invocation records filtered to scheduled events with a CPU measurement:

| Measure | Observed value |
|---|---:|
| Scheduled invocations | 1,440 |
| Platform outcome `ok` | 1,440 |
| Mean CPU | 4.53 ms |
| P95 CPU | 15 ms |
| Maximum CPU | 34 ms |

Cloudflare documents 10 ms CPU for Free invocations, including Cron Triggers, with flexibility for infrequent overruns. Network waiting does not count as CPU. The observed `ok` outcomes above 10 ms are therefore not evidence of a larger contractual budget. Keep one location per minute; profile the expensive path before increasing concurrency. Free's outbound ceiling remains 50 per invocation; FRANK's fetch-start backstop is 45. [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

There were four error-level records, all **“Cron heartbeat write failed:”** with a deadline error. These count reported failures, not independently verified final KV outcomes:

| UTC timestamp | Observed failure |
|---|---|
| 2026-12-06 11:46:46.054 | Heartbeat deadline |
| 2026-12-06 12:10:46.548 | Heartbeat deadline |
| 2026-12-06 12:42:47.490 | Heartbeat deadline |
| 2026-12-06 15:05:47.811 | Heartbeat deadline |

Three stacks included `assertBeforeDeadline` and `awaitWithinDeadline`; one terminated through the deadline timer. These errors are caught, which explains how all invocations can have outcome `ok`.

These records do **not** demonstrate the separate heartbeat read-error overwrite reproduced in the code audit. A guard before a put can prevent the put from starting; a timeout while awaiting an already-started operation has different implications. The next useful evidence is the failing stage, elapsed time, remaining budget, whether a put started, and the next successful heartbeat write. Do not increase the three-second budget without that distinction.

The public health snapshot at **2026-12-07 11:38:11.963 UTC** returned HTTP 200: all five locations ready on model60, no reported degradation, heartbeat at 11:37:11 UTC, oldest forecast about eight minutes. This is a point-in-time recovery observation, not proof of uninterrupted health across the day.

## Log retention and capacity

The account's Usage view confirmed seven-day retention and no daily-cap days among the first seven days of December. Complete days December 1–6 contained approximately **0.00234–0.00310 GB/day** of Workers logs. That is under 0.7% of the current **0.5 GB/day** Free ingestion allowance. December 7 was incomplete when inspected and is excluded from that daily range.

Cloudflare's current Observability pricing took effect December 1: the Free allowance is 0.5 GB/day across the applicable telemetry data, with seven-day retention. It replaces the old three-day assumption in the project notes. Hitting the daily cap stops ingestion until the next UTC day; no such cap was reported for this account in the inspected period. [Cloudflare Observability pricing](https://developers.cloudflare.com/observability/pricing/)

This leaves room for small structured decision/failure logs. It does not justify payload dumps or high-volume debug traces. No token, Authorization header, forecast body, IP address, or credential has been copied into this report.

## Reproduce the counts

Open Cloudflare → Observability → Visualizations, select the fixed UTC interval above, and filter `$metadata.service = frank-forecast`. Use these additional filters and aggregations:

| Question | Filter | Aggregation |
|---|---|---|
| Visits and outbound starts | `event = cron_tick_completed` | Group `locationId`; count, sum/max `subrequestCount`, max `durationMs` |
| Healthy shortcut vs contact | `event = cron_tick_completed` | Group `outcome`; count, max duration and subrequests |
| DMI/MET results | `event = upstream_attempt`, `requestStarted = true` | Group `provider` and `outcome`; count |
| Successful KV writes | `event = kv_write` | Group `category`; count |
| Scheduled CPU | `$workers.eventType = scheduled`, CPU field exists | Group `$workers.outcome`; count, avg/P95/max `$workers.cpuTimeMs` |
| Caught errors | `$metadata.level = error` | Inspect Events, timestamps and stacks |

Use the aggregates rather than assuming an event list contains every row. If Cloudflare displays an incomplete-results warning, narrow the interval or retrieve complete disjoint intervals before adding counts. The dashboard was left on the five-location aggregate for inspection.

## Decisions supported by this sample

1. Keep one city per tick. The five-city rotation is balanced; CPU tail and occasional 42-second work argue against increasing per-invocation work.
2. Keep the 45-start budget and bounded deadlines. The measured peak of nine is healthy, but cannot prove an unobserved retry path stays below the platform cap, especially with redirects.
3. Investigate heartbeat failure stages, and fix the separately reproduced read-error overwrite. Do not treat all platform-`ok` ticks as error-free.
4. Do not lengthen provider calls or raise retry counts based on this day. Twelve 429s and two timeouts do not show that longer waits would have succeeded.
5. Add bounded state-transition evidence only where needed to count degradation episodes; the present data cannot supply that number honestly.

The related code findings, proposed fixes, and test evidence are in [the engineering audit](2026-12-07-engineering-audit.md).
