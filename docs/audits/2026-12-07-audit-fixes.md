# December audit fixes

Implemented on 7 December 2026 after approval of the [engineering audit](2026-12-07-engineering-audit.md). All seven confirmed findings have fixes and regression coverage. The checkout already contained substantial earlier work; it was preserved. This report distinguishes the new fixes from that existing diff. Implementation was verified locally before the subsequent request to publish; release preparation is recorded below.

## What changed

| Finding | Plain-language explanation | Implementation |
|---|---|---|
| Unreadable forecast could be published | Check the actual bytes before replacing the saved forecast. If the browser-serving route would reject them, leave the last readable snapshot in place. | `worker/index.ts`: `writeCachedForecast` serializes once and passes those bytes through `parseForecastCache`, which revives readings and uses the existing location-aware contract validator. Only accepted bytes reach KV. An invalid cold warm cannot report readiness. |
| Failed heartbeat read could erase other locations | “Could not read the notebook” must not mean “the notebook is empty.” A failed read now prevents the merge write. | `fetchCronHeartbeat` propagates storage/deadline errors to `writeHeartbeat`'s existing error handler. `readCronHeartbeat` keeps tolerant public reads. Missing or malformed records still follow the existing bootstrap path; no concurrency or schema-recovery redesign is included. |
| Outlook windows showed elapsed hours or mismatched dates | Offer only time still available. The card, calendar, share text, warning overlap, click target, and wind/wave summary all refer to the displayed interval. | `findLaunchWindows.ts` clips outlook starts to now and rechecks minimum duration. Daylight-only keeps whole-hour rounding; unrestricted windows can begin partway through an hour. `PaddlePlanner.tsx` shares `windowInterval` and selects readings from the containing block through the closing sample. Near-limit counts exclude amber readings wholly outside the remaining interval. |
| An old notification restored a looser setting | A late message from another tab now prompts a read of what is saved today, rather than applying the older value carried by that message. | `useSettings.ts` reads the current active or Custom storage key and retains the existing pending-edit reconciliation. Failed/missing reads do not replace the live state. No storage-schema reset was added. |
| Deployment accepted weak readiness evidence | A 200 response is not enough by itself. A 503 carrying the right version header is not a successful promotion. | `warm-worker.mjs` verifies candidate identity, release, generation readiness, location/configuration, payload version and a nonempty hourly array. New `worker-readiness.mjs` requires production HTTP 200 and readiness for all five configured locations. The workflow supplies the uploaded version ID and runs the check before Pages. |
| Escape closed two layers | One press closes the manual. A second press can close the explanation beneath it. | `SafetyManualModal.tsx` handles Escape in capture and marks it handled. `TripProfilePanel.tsx` ignores a handled Escape. Focus returns to the manual trigger. |
| Screen-reader timeline omitted visible data | Navigating an hour now announces its weather and where the wind comes from, as well as the existing readings. | `TimelineBar.tsx` uses the MET symbol description and localized wind origin. Missing direction is announced as unknown. English and Danish are covered. |

The planner still offers long-range outlook windows, as requested. These changes do not alter wind, wave, gust, cold-water or sector thresholds. They do not change cron rotation, provider retry caps, Retry-After handling, marine circuit behavior, or the shared run manifest.

## Publication and deployment boundaries

```mermaid
flowchart LR
  A[Assemble forecast] --> S[Serialize once]
  S --> V[Revive and validate with read contract]
  V -->|accepted| K[Write exact bytes to KV]
  V -->|rejected| O[Keep prior snapshot]
  K --> W[Warm checks candidate response]
  W --> P[Promote candidate]
  P --> H[Verify production health and release]
  H -->|ready| F[Publish Pages]
```

Publication validation is an invariant about the stored representation, not a second forecast algorithm. It adds JSON parsing, revival and validation on writes, without adding a KV read. Its production CPU cost has not been measured. The earlier telemetry already showed limited CPU headroom on some invocations, so compare CPU after deployment rather than claiming the extra validation is free.

The Node deployment helpers read bounded JSON and reject malformed UTF-8. Successful forecast and health responses have a 2 MiB ceiling; initialization responses retain a smaller 64 KiB ceiling. Oversized responses fail closed. The 2 MiB number is a deployment guard, not a guaranteed maximum implied by the forecast schema. No provider response body, authorization header, or warm token is echoed by these new checks.

The production verifier keeps ten attempts and six-second spacing, with a five-second timeout including each body read. It checks the expected version and all six release fields in both headers and body, exact location membership, storage availability, and exact-generation readiness. It does not impose a new requirement that every provider be undegraded: a valid last-good ingredient can still support a ready location under the existing contract.

If warming fails, the current live Worker keeps traffic and Pages does not publish. If the verification after promotion fails, Pages does not publish, but the newly promoted Worker remains live. This change adds no automatic rollback. The previous version ID printed by the workflow remains the manual recovery path.

## Release identity

The local release is now **`api2-model62`**. API schema 2, assembled-cache schema 2, marine schema 3 and payload version 8 remain unchanged. `AUDITED_PREVIOUS_FORECAST_GENERATIONS` retains the full **model60** descriptor.

At **13:05:38 UTC on 7 December**, the read-only production check returned HTTP 200, all five locations ready, model60, and Worker version `f1c9e77a-3ba9-4f49-b1a2-81df313b210c`. That confirms model60 was deployed; it does not claim model62 has been exercised in production.

The checkout entered this work with a model61 draft. Its baseline was backed up to ignored `tmp/audit-fixes-dec/draft-model61-baseline.json`, and the earlier full diff to `before.patch`. A fresh model62 namespace avoids assuming no model61 candidate ever wrote data. The committed model60 generated baseline was restored byte-for-byte, then `npm run release:record-model` generated model62 from the current source. No hash or semantic-input entry was edited by hand, and the contract guard was not changed to make the revision pass.

## Why these tests exist

These are focused regressions for demonstrated defects. The earlier ordinary suite passed while the defects were present; an additional passing count alone would prove little. The publication, heartbeat, settings, planner, modal, timeline and readiness cases were first exercised against the broken behavior, then checked after the fixes.

| Test file / cases | What the assertions establish |
|---|---|
| `tests/worker/routes.test.ts`: invalid cold warm | A malformed provider timestamp cannot create an assembled snapshot or a false readiness response. |
| Same file: invalid replacement | A cron build that the read contract rejects leaves the prior stored bytes intact, and a public request can still read that forecast. |
| Same file: heartbeat read failure | A rejected heartbeat get does not cause a put that overwrites four seeded location records; serving the forecast still works. Existing heartbeat suites retain missing-key, cadence and merge coverage. |
| `tests/hooks/useSettingsLifecycle.test.tsx`: delayed notifications | After tightening wind from 5.5 to 4 m/s and merging another tab's daylight change, old notifications for active and Custom keys cannot undo either change. Both live values and saved records are checked. |
| `tests/features/planner/findLaunchWindows.test.ts`: four remaining-time cases | An elapsed daylight slice disappears; clipping rechecks duration; amber wholly before the usable interval does not inflate the near-limit count; daylight rounding excludes a partly elapsed hour. |
| `tests/components/PaddlePlanner.test.tsx`: next-day slice | Distinct earlier, current and closing readings prove the summary excludes the unused day while retaining the closing sample. Card date, share text, warning overlap and card/calendar selection use the actual slice. |
| Same file: partial-hour calendar label | A 16:30 start is announced as 16:30, not 16:30:00 from appending a second suffix. |
| `tests/components/interactionRecovery.test.tsx`: stacked Escape | Opening both layers, then pressing Escape twice, verifies one dismissal per press and focus restoration. |
| `tests/components/OutlookSemantics.test.tsx`: timeline descriptions | Hourly/outlook entries expose localized condition and wind origin, with truthful missing-value wording. |
| `tests/scripts/warmWorker.test.ts`: candidate response cases | HTML, empty JSON, wrong location/version/release, missing readiness and oversized responses fail. Existing serial order, stagger, authentication, Retry-After and deadline assertions remain. Successful fixtures now contain the actual metadata required by the gate. |
| Same file: production response cases | A matching-version 503, wrong-version 200, incomplete readiness or transport failure must retry rather than pass. Repeated 503 exhausts the bounded check. A healthy response succeeds. |
| Same file: bounded body cases | A stream without Content-Length is still limited and cancelled; invalid UTF-8 is rejected; a legitimate health body with warning-summary strings larger than 64 KiB is accepted within the 2 MiB bound. |
| Same file: workflow structure | The existing upload → warm → promote → Pages dependencies remain enforced; the new checks are wired into the appropriate jobs. |

No test was deleted in this implementation pass. The nine maintenance tests removed in the earlier audit belonged to the deleted, expired notice; that separate deletion is documented in the audit report. Existing safety assertions were not weakened.

## Challenge review

Separate review passes challenged the Worker changes, the planner and the deployment checks. They found two worthwhile corrections before completion:

- The first planner patch corrected the displayed time but still summarized earlier nominal blocks. The follow-up fixes the summary and tests it with deliberately different readings. It also removes a duplicate seconds suffix from a calendar label.
- A first readiness body bound of 64 KiB was too small for a legitimate health response containing longer warning summaries. The reviewer reproduced that rejection. The final bound is 2 MiB, and the regression uses the Worker's string-shaped `warningsSummary`, not an invented array shape.

The [audit report](2026-12-07-engineering-audit.md#review-method) records the review method. The checks above test specific failures and do not establish exhaustive coverage.

## Verification

| Check | Result |
|---|---|
| `npm run lint` | Passed |
| `npm run test -- --maxWorkers=2` | 917 tests across 66 files passed |
| TypeScript project build (`tsc -b`) | Passed |
| `npm run worker:typecheck` | Passed |
| `npm run worker:types:check` | Generated bindings match |
| `npm run test:worker-runtime` | 7 passed |
| `npm run release:check-contract` | Passed: API v2, model62, five locations |
| `npm run worker:dry-run` | Passed; 249.47 KiB upload, 60.05 KiB gzip; no deployment |
| `npm run test:e2e` | Production build passed; 14 Playwright checks passed, 18 pre-existing project skips |
| Final targeted readiness suite | 29 passed after correcting the warning-summary fixture to match the Worker |

Lint was repeated after the final test-fixture change and passed. Browser checks use Chromium projects and deterministic fixtures; they are not a live-provider or Safari/Firefox certification. Local command output and the initial failing probes are retained under ignored `tmp/audit-fixes-dec/`.

## What remains a separate decision or measurement

Weather-only returning to Medium, long Retry-After circuit policy, redirect accounting, concurrent KV merges and service-worker retention remain the separate questions listed in the audit. They were not silently changed as part of these fixes. A failed heartbeat read is now safe from the reproduced overwrite, but that does not make KV read-modify-write atomic across concurrent invocations.

After deployment, recheck all five locations and measure CPU, readiness failures and heartbeat error logs. Local tests demonstrate the specific contracts above; they do not prove that every provider or browser condition has been covered.

## Publication preparation

The subsequent request to publish exposed a separate CI blocker: the full `npm audit --audit-level=high` check reported nine high-severity and two moderate dependency findings. The earlier production-only audit did not cover these development tools. The existing CI gate was kept intact.

The tooling update uses Wrangler 4.171.1, Vite 8.2.6 and Vitest 4.1.12. Cloudflare's old test package pinned vulnerable dependencies even at its newest release, so it was replaced with the supported `@cloudflare/vitest-plugin` 1.10.4. The plugin import and test type path changed; the runtime test assertions and local-only binding configuration remain. See Cloudflare's [test setup documentation](https://developers.cloudflare.com/workers/testing/vitest-integration/write-your-first-test/). Transitive dependencies were refreshed within their supported ranges; no forced downgrade, audit exclusion or dependency override was introduced. The resulting full audit reports zero vulnerabilities.

`worker-configuration.d.ts` was regenerated with the project command for the new Wrangler runtime declarations. The compatibility date and production binding configuration were not changed. The new generated interfaces also require updating the test-only execution-context and tracing stubs; those additions do not alter production behavior.

After the tooling update, lint, all 917 unit tests, all seven Worker runtime tests, generated-type checks, Worker type checks, the release contract, the Worker dry run and the production build passed again. The browser run again passed 14 checks with the same 18 existing project skips. Logs are retained as `publish-unit.log` and `publish-e2e.log` in the local evidence directory.

The first publication run stopped at `npm ci`: the lockfile omitted two optional transitive entries, `@emnapi/runtime` and `@emnapi/core`. This was reproduced using npm 10 in an empty directory. An initial regeneration also introduced an unintended local package link; that follow-up run was cancelled before candidate upload. The corrected regeneration retains the tested package versions, includes the missing entries and contains no local links. Neither attempt changed production, and no CI gate was bypassed.
