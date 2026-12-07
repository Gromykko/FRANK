# FRANK engineering audit

Reviewed 7 December 2026 against the working tree. This report records findings and proposals from this review; it is not a certification of every branch, browser, provider response, or paddling decision.

**Implementation follow-up:** the user subsequently approved fixes for findings 1–7. See [the implementation and verification report](2026-12-07-audit-fixes.md). The findings, local model61 descriptor, and test counts below describe the earlier audit snapshot; the follow-up prepares model62 and records the newer checks. Neither report claims a production deployment of these fixes.

## Scope and evidence

The review traced the paths from provider data through forecast assembly, persisted snapshots, health and deployment gates, browser cache and settings, safety decisions, launch windows, and the interface. It also checked the release contract, scheduled maintenance, service worker, documentation, tests, and selected failure paths. The September audit was consulted after the initial review to distinguish existing work from new findings.

The repository already contained substantial uncommitted September work when this review began. Those existing changes are not December fixes and were preserved. New December application changes remove the expired September DMI maintenance notice and correct two factual statements in outlook help. The issues below remain proposals unless explicitly described as fixed. There was no commit, push or deployment during this review.

Production was observed on `api2-model60`; the existing local release descriptor and generated baseline describe `api2-model61`. This review did not regenerate that baseline or introduce another revision. Local reproductions apply to the working tree, and are not automatically proof of incidents on the deployed version.

Findings are supported by source tracing and targeted local probes. A probe that uses a fake provider or storage does not establish how often that condition occurs in production. The browser check used local Chromium and a deterministic forecast fixture; it does not establish Safari, Firefox, or real-device behavior.

### Review method

Separate review passes covered the Worker/deployment paths, domain/settings/planner behavior, and interface/accessibility. Findings were challenged against the source and reproduced where practical.

The review used small, scoped changes, explicit assumptions, adversarial checks and observable regression tests. React and Cloudflare guidance informed the platform checks. No new application dependency was installed for the review. The evidence and limits of each finding are recorded below.

## Production evidence

The [separate telemetry report](2026-12-07-production-telemetry.md) records the exact 24-hour window, query definitions and limitations. In that window:

- All 1,440 scheduled invocations finished with platform outcome `ok`, with exactly 288 visits per location.
- Completed cron ticks counted 742 outbound fetch starts. Separately, service logs recorded 517 instrumented DMI/MET attempts, including twelve 429s and two timeouts; warning requests do not emit the same attempt event. These queries have different invocation scopes and timestamp boundaries, so their difference is not an exact warning-request count.
- Successful KV writes totaled 713. This is a rolling window, not the account's UTC billing-day balance.
- Scheduled CPU averaged 4.53 ms, P95 was 15 ms and maximum was 34 ms. There were four caught heartbeat deadline errors despite the overall successful invocation outcomes.
- The subsequent health snapshot returned 200 with all five locations ready and no reported degradation.

The logs support keeping one location per minute and investigating heartbeat failures. They do not prove zero degraded episodes, that longer provider timeouts would help, or that the locally reproduced heartbeat overwrite occurred in production. Retained-week query results were incomplete and are not reported as exact totals.

## Prioritized findings

### 1. A successful warm can publish a snapshot that the public route rejects

A provider response with a valid forecast body and a malformed `Last-Modified` value can produce an authenticated warm response of 200 even though an immediate public read returns 503. The local probe used the same in-memory KV for both requests and confirmed that the assembled key existed, so this reproduction does not depend on propagation delay. It tested a cold publication; replacement of an existing good snapshot follows from the same write path but was not separately simulated.

The timestamp passes through `worker/providers.ts:915`, `worker/forecastModel.ts:953`, and `worker/cacheHealth.ts:24`. The assembled write in `worker/index.ts:1352` does not apply the validator called by the read at `worker/index.ts:580` and defined in `src/features/forecast/validatePayload.ts:250`. A successful warm is intended to support promotion readiness, so accepting bytes that the serving path cannot read undermines that guarantee.

Proposed fix: validate the exact serialized and revived candidate using the same read contract before publishing, retain the previous snapshot on failure, and fail the warm. Discarding an invalid optional provider validator at ingestion is another possible contract, but should be decided explicitly. Test both initial warm and attempted replacement of a good snapshot. Check CPU and release-contract consequences.

### 2. A failed heartbeat read can erase other locations' records

`worker/index.ts:270` treats a failed heartbeat read like an absent value. The merge at `worker/index.ts:338` can then initialize empty maps and write them back. A scheduled-handler probe seeded four combined location records, made only heartbeat reads fail, and left writes enabled; the result retained at most one record. No competing writer was involved.

This affects operational health evidence rather than the forecast values themselves. A targeted fix can keep tolerant reads for serving while making the writer distinguish a missing key from a failed read. On a read error, skip and log the merge rather than write an empty base. Test missing key, failed read, and successful merge separately; corrupt or future-schema data require their own recovery policy.

### 3. Outlook windows can show expired times or the wrong day

The planner retains an in-progress outlook block, but its block-window calculation at `src/features/planner/findLaunchWindows.ts:169` does not clip the block to the current time. A local probe at 16:00 UTC produced a 12:00–15:00 daylight window from a 12:00–18:00 block whose sunset was 15:40 UTC. `src/features/forecast/useForecast.ts:204` retains the containing block, and `src/App.tsx:138` supplies the current time to the planner. Near-limit counts use the same search.

A separate probe found that a multi-day outlook run can select a later day's longest daylight slice. The returned slice is correct, but the share date at `src/components/PaddlePlanner.tsx:485` and card date at `:501` use the nominal first row's day. The calendar uses the actual slice. The probe exercised the returned window shapes; the display consequence was traced in React source, not reproduced by mounting the card.

Proposed fix: clip the window to its remaining usable time and reapply minimum duration. When Daylight Only is enabled, retain the whole-hour daylight rule; do not introduce new rounding into the unrestricted path. Preserve the qualifying closing endpoint, and use the actual displayed start for the card and share date. Also review warning overlap and click target, which reference the nominal block at `src/components/PaddlePlanner.tsx:431` and `:498`. Cover expired partial blocks and a slice on the next day in regression tests. Keep long-range windows available, as explicitly requested by the user.

### 4. A delayed storage event can restore a looser live cap

A settings probe replayed stale cross-tab notifications after a local commit. It tightened the wind maximum from 5.5 to 4 m/s and simulated another tab changing daylight preference. Before the stale events, the live state contained both changes; replaying the older record then changed the live wind maximum back to 5.5. The desired-behavior assertion failed in `tmp/audit-dec/settings-race.probe.tsx`. This was a synthetic storage-event replay in the test DOM, not a two-browser-tab timing experiment, and it did not establish a recovery time or separately assert the final stored bytes.

`src/hooks/useSettings.ts:568` processes `event.newValue` without checking whether the underlying storage record has since advanced. Once the local pending mutation has cleared, the stale event can replace the live state. The local probe models delayed notification delivery; it does not quantify incidence in browsers. Review both active and remembered Custom records and preserve deliberate concurrent edits. A regression should assert the live result after the stale event, not only the persisted bytes.

### 5. Candidate warm and promotion checks accept weak evidence

`scripts/warm-worker.mjs:88` accepts any 200 response. In a local mock, HTML from an unrelated application was reported ready for all five locations. The preview URL is validated upstream, so this is a missing defense against a wrong or malformed response, not evidence that production contacted the wrong app. A stronger gate would inspect bounded JSON, candidate release headers, readiness, and location identity.

The promotion check in `.github/workflows/deploy.yml:366` compares the release version, but the shell pipeline can succeed when `curl -f` receives a 503 with a matching version header because the downstream command exits successfully. A loopback check reproduced curl's exit 22 alongside the header output; the pipeline consequence follows from the workflow's implicit-shell behavior, rather than a full Actions reproduction. Worker errors can carry the version header (`worker/index.ts:1751`). Decide whether Pages promotion must also require a healthy, ready production release; if so, require a successful HTTP response and verify readiness within the existing bounded retries. Test matching-version 503, wrong-version 200, incomplete readiness, and healthy readiness. No deployment was triggered in this review.

### 6. Escape dismisses both the manual and the underlying explanation

`src/components/TripProfilePanel.tsx:40` and `src/components/SafetyManualModal.tsx:44` independently listen for Escape on `document`. In a local Chromium session at 320 × 568, opening “About the modes,” then the manual, then pressing Escape closed both. Focus ended on the manual trigger. Only the topmost dialog should respond to that dismissal. A narrow interaction regression can open both and check that the explanation remains open after the manual closes.

### 7. Forecast-strip labels omit two visible readings

The timeline hides its visual weather and wind-direction rows from assistive technology at `src/components/TimelineBar.tsx:527`, while each option's label at `:717` includes speed, gusts, and other numbers but omits condition and direction. The selected-conditions panel exposes both elsewhere (`src/components/ConditionsSnapshot.tsx:83`), so the data are not globally inaccessible; a user navigating the strip must leave it to hear them. Consider adding localized, truthful condition and source direction to each option, including missing-data cases, and test hourly and outlook examples.

## Product decisions and conditional risks

- **Weather-only return:** `src/components/TripProfilePanel.tsx:120` always selects Medium when Weather only is toggled off, even when the previous profile was Chill, Pro, or Custom. Restoring the previous profile or explicitly naming the destination would change behavior and needs a product decision; switching from Chill to Medium can loosen limits.
- **Provider retry behavior:** `worker/providerTransport.ts:465` exits early on a long explicit 429 before the normal event-circuit path at `:500`. Existing tests pin this behavior. Test a second request using the same event memo before deciding whether host-wide deferral should change. No extra production traffic was demonstrated.
- **Subrequest budget:** `worker/execution.ts:409` budgets fetch starts; redirects can consume additional platform subrequests. Test a redirect near exhaustion before changing redirect or accounting policy. No redirect incident was observed.
- **Concurrent KV merges:** heartbeat and manifest read-modify-write operations may lose concurrent updates under KV consistency and same-key write constraints. This is separate from the deterministic read-error overwrite above. Simulate competing readers before choosing stronger coordination; the manifest is a hint, and the review found no basis for a broad storage rewrite.
- **Service worker retention:** the shell is staged and completion recorded last, with one previous cache retained. Previous selection uses install time, which can differ from the last active build when waiting builds are superseded. No outage was demonstrated.

## Interface checks

The deterministic Chromium fixture was inspected at 320 px with the initial view and expanded settings in light and dark themes. Document width matched the viewport in those states. Buttons with nonzero layout size measured at least 24 × 24 CSS px in the expanded settings state; this was not an exhaustive touch-target or overlap audit, and pseudo-element hit areas were not verified. The main muted-text token against its panel background calculated approximately 4.86:1 in dark and 5.79:1 in light. These measurements do not establish contrast for every element or screen.

The review covered the profile explanation, manual, forecast timeline and snapshot, settings, location selection, privacy disclosure, warnings, attribution, theme and disclosure controls. The 320 px screenshots are retained in ignored `tmp/audit-dec/` for local inspection. No redesign is included in the cleanup.

## Architecture: keep the structure, improve the boundaries

The useful design is already present: the browser reads assembled snapshots; the Worker owns provider access and generation-specific publication; raw ingredients can be reused; catalogue discovery is separated from accepting a complete position series; deployment warms a candidate before promotion; and budgets bound each invocation. Replacing those mechanisms wholesale would discard protections without addressing the reproduced failures.

```mermaid
flowchart LR
  P[Provider responses] --> R[Reusable raw ingredients]
  R --> A[Assembly and provenance]
  A --> V[Proposed shared publication validator]
  V --> K[Generation snapshot in KV]
  K --> H[Public read validator]
  H --> B[Browser forecast]
  B --> S[User settings and safety analysis]
  S --> W[Effective launch interval]
  W --> C[Card, calendar, share and warnings]
```

The validator before publication is proposed, not implemented. The diagram makes the missing invariant visible: the bytes accepted for storage should also be accepted by the public reader.

| Area | Concrete seam worth improving | Why, and what not to do |
|---|---|---|
| `worker/index.ts` | `writeCachedForecast` and the existing read validator; later isolate heartbeat persistence | Share the snapshot contract and distinguish failed reads from absence. Do not scatter route handlers into files that still need dozens of shared flags. |
| `worker/providers.ts` | Provider-specific acquisition, manifest discovery and raw ingredient validation | Keep transport retries in `providerTransport.ts` and model meaning in `forecastModel.ts`. Extract a responsibility when it has a small stable interface, not because the file crosses a line count. |
| `findLaunchWindows.ts` / `PaddlePlanner.tsx` | One canonical effective start/end pair alongside source indices | Cards, warning overlap, calendar and shares should consume the same interval rather than reconstructing dates independently. |
| `useSettings.ts` | Shared reconciliation for local commits and incoming notifications | Centralize pending-mutation and freshness decisions without moving browser lifecycle orchestration into a generic store framework. |
| `worker/health.ts` | View-model preparation versus escaped HTML rendering | An eventual split can make rendering easier to review. Preserve escaping and actual freshness semantics; this is less urgent than the bugs. |

A large module is a maintenance signal, not proof it needs twenty classes. This application mainly uses functions, data types, hooks and React components. Interfaces are useful where implementations actually vary; wrappers around one function do not make a boundary safer. Apply the useful part of single responsibility: give publication, transport, selection and presentation distinct contracts, then test those contracts. No framework migration or SOLID-themed class hierarchy is justified by this audit.

The build already separates the chart chunk. Measured gzip sizes were about 129.5 kB for the entry JavaScript, 100.8 kB for charts and 14.3 kB for CSS. These sizes alone do not prove a loading problem; no new Core Web Vitals or real-user performance measurement was made. Do not replace the chart library based on bundle size alone.

## Changes completed in this review

- Removed the time-limited September DMI maintenance component and policy, its call site, unused styles, three dated translation entries and its nine feature-specific tests. The notice had expired on September 11; this does not remove live source degradation reporting.
- Corrected timeline help that described every outlook block as six hours and said gusts were never forecast there. The manual already allowed occasional twelve-hour blocks and gust-bearing transition blocks. The correction changes explanation, not verdicts or available windows.
- Updated the documented Cloudflare log retention/cap to the December pricing and added this report and the separate telemetry report.
- Appended dated, plain-language and technical explanations of the reproduced bugs to the private, ignored `an.md` and `an2.md`. Existing sections were preserved. Replaced an arbitrary line-count splitting rule with responsibility-based guidance and removed the deleted maintenance test's catalogue entry.

The help review also checked the distinction between provider facts and FRANK policy. The 80% near-limit band and gust multiplier are application choices, not a claim that a federation publishes those exact rules. No wind, wave, cold-water, sector or gust threshold was changed in this audit. Exact DKF assessment figures were not independently recertified from the linked Drive documents during this pass; do not present this review as a new certification of those numbers.

## Test usefulness and coverage limits

The ordinary suites were run, and selected failure-sensitive assertions were inspected and challenged. This is not a claim that every assertion in every test was independently reviewed. A passing suite is useful regression evidence, not proof that the untested publication and stale-event paths work.

The nine deleted maintenance tests belonged to a deleted, expired feature. No unrelated safety assertion was removed or relaxed. Two no-sun planner cases overlap between `tests/contracts.test.ts` and `tests/features/planner/findLaunchWindows.test.ts`; consolidate only after confirming equivalent boundary coverage. Chart tests that match exact source strings are brittle; replace them with observable behavior coverage before deleting them. Neither cleanup was performed merely to reduce a test count.

Adversarial probes live under ignored `tmp/audit-dec/` as `.probe.ts` or `.probe.tsx` files, selected by explicit `.mjs` configs. Some assert the broken behavior to demonstrate it; the settings probe instead asserts the desired behavior and fails. They are separate from the passing suite and are not a substitute for regression tests with correct expectations. The eventual fixes should turn each demonstrated bug into one focused permanent regression, using parameterized cases where the same invariant applies.

## Verification

| Check | Result and scope |
|---|---|
| `npm run lint` | Passed |
| `npm run test -- --maxWorkers=2` | 889 tests across 66 files passed after the maintenance removal and outlook-help correction |
| `npm run worker:typecheck` | Passed |
| `npm run test:worker-runtime` | Seven tests passed |
| `npm run worker:types:check` | Passed |
| `npm run release:check-contract` | Passed: API v2, `api2-model61`, five locations in the existing local tree |
| `npm run worker:dry-run` | Passed; bundle 249.38 KiB, 60.02 KiB gzip; no deployment |
| `npm run build` | Passed |
| Playwright production-bundle suite | 14 passed, 18 pre-existing project skips; run before the final presentation-only cleanup |
| `npm audit --omit=dev` | Zero reported production dependency vulnerabilities; not a guarantee of application security |
| Targeted adversarial probes | Publication, heartbeat and planner defects reproduced; stale-settings desired assertion failed as expected |

Worker checks were run before the final presentation cleanup, which did not change Worker code. Lint, the release contract, production build and the full unit suite were repeated after the final application changes. The existing outlook-help test now includes a gust-bearing block and a twelve-hour block, with an independent expected Copenhagen time range. The nine-test reduction from 898 to 889 is accounted for by the deleted maintenance feature, not by weakening the reproduced failures. Local evidence is retained in `tmp/audit-dec/`, including `unit-final-help.log`, `e2e.log`, `adversarial-worker.log`, `planner-repro.log` and `settings-repro.log`.

The forecast release contract classifies `worker/index.ts` as a semantic model input and `worker/providerTransport.ts` as an operational input (`scripts/forecast-model-contract.mjs:38`). Any change to either must follow the corresponding release-contract checks; do not infer that every operational change changes forecast semantics.

## Proposed review batches

The findings should be reviewed in small, independently testable changes rather than a mass rewrite:

1. Validate assembled snapshots before publication, preserving the previous accepted forecast.
2. Separate heartbeat read failure from an absent key on the write path.
3. Correct outlook time clipping and date-dependent card, share, and warning behavior.
4. Resolve stale cross-tab settings events without losing independent changes.
5. Strengthen warm and promotion checks after deciding the readiness contract.
6. Fix the modal Escape interaction and improve timeline option descriptions.
7. Consider weather-only restoration and the conditional infrastructure risks as separate product or design decisions.

Each batch needs focused regression coverage and appropriate release checks. No change to safety thresholds or product policy is implied by identifying these issues.
