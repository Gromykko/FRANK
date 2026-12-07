# FRANK engineering audit

Reviewed on 7 September 2026, starting from commit `5d25666`.

## What this review covers

This is a source, test, documentation and browser review of the current app. It is not a certification that every line is correct, that every branch has been exercised, or that the forecasts guarantee safe paddling.

The review followed the paths that can change what a paddler sees: provider responses, validation, retained ingredients, assembled forecasts, browser persistence, personal limits and launch windows. It also examined deployment, destructive maintenance commands, accessible controls and the private learning manuals.

Three parallel reviews covered the Worker, the interface, and architecture/tests/documentation. A separate integration review checked their changes. Generated Cloudflare declarations, the dependency lockfile and third-party dependencies were checked through their tooling, not treated as hand-audited application source. Browser checks used desktop and small-screen Chromium projects; they are not a Safari or Firefox compatibility claim.

UI redesign suggestions are listed separately below. They require a product decision and have not been implemented.

## Findings fixed in this working tree

### 1. A successful warm response did not always mean a saved forecast

In plain English: the deployment could be told that a city was ready even though the Worker had failed to save its forecast. The newly promoted Worker could then have nothing to serve for that city.

`worker/index.ts`, `_refreshForecastCache`, caught an assembled-forecast KV write failure and returned the fresh in-memory payload. That is useful for a best-effort refresh, but an authenticated deployment warm is a persistence check. The catch now rethrows for `deployment-warm`. It leaves the ordinary refresh behavior unchanged.

The new route regression rejects the assembled write on two consecutive warm calls. Both must return 503, neither may claim generation readiness, and neither may leave an assembled snapshot in the fake KV store.

One existing heartbeat test used a failed assembled write merely to keep its fixture cold. That fixture now saves successfully, verifies that save, and explicitly removes its own fixture snapshot before the next request. Its heartbeat-throttle assertions remain. A persistence failure is no longer used as a shortcut to simulate a successful cold warm.

### 2. The cleanup CLI could delete by default

In plain English: asking the cleanup script to run, or mistyping an option, could authorize deletion. It also treated the release in the local checkout as proof of what production was running.

The underlying `gcWorkerKv` function already defaulted to a dry run. Its CLI wrapper did not: every invocation without `--dry-run` applied deletion, and it supplied the local descriptor as its own active-release evidence.

`scripts/gc-worker-kv.mjs` now:

- Defaults to a dry run and requires an explicit `--apply`.
- Rejects unknown, duplicate or conflicting options.
- Reads production `/health` before applying cleanup. The URL must be the root production `frank-forecast.<account>.workers.dev` origin, not a candidate preview URL.
- Requires all six release fields in the response headers and body to agree with the local release.
- Disallows redirects and bounds that request by time and body size.
- Checks production again immediately before deletion, after confirming the key list.

The workflow passes `--apply` explicitly and supplies the repository's Worker base URL. Cleanup remains best effort and stays in its existing position after promotion. No remote cleanup was executed during this audit.

This is not an atomic transaction between Cloudflare deployments and KV. An independent manual deployment could still race a sampled health check. The workflow's existing release serialization remains important.

### 3. Preparation recovery could stop polling while offline

In plain English: a phone that lost its connection while the app was preparing a forecast could exhaust its two timer checks. Coming back online while the tab was hidden would not necessarily recover it.

In `src/features/forecast/useForecast.ts`, the initialization retry callback now keeps scheduling its slow offline check until connectivity returns. It makes no forecast requests while offline. Existing cleanup still cancels the timer on unmount or state change.

The regression stays hidden and offline through several poll intervals, then restores connectivity without a focus event. It requires the next timer check to fetch and recover. This test failed against the original implementation before the fix was applied.

### 4. Weather-only mode could make the profile radio group unreachable by Tab

The profile group used a roving tab stop, but weather-only mode selected no profile in that group. Every profile consequently had `tabIndex=-1`.

`TripProfilePanel.tsx` now leaves the first profile tabbable when none of the group's options is selected. The selected state is unchanged; keyboard users can enter the group and then choose a profile.

### 5. JavaScript scrolling ignored reduced-motion preferences

CSS alone did not control calls that explicitly requested smooth scrolling. Timeline and chart reveal scrolling now use a small shared `preferredScrollBehavior` helper. With reduced motion enabled it returns `auto`; otherwise it retains `smooth`.

The timeline interaction tests exercise both preferences. The chart source-wiring check verifies that its reveal path uses the same helper; it is not, by itself, a real-browser chart animation test.

### 6. A right-click could start chart dragging

`WeatherCharts.tsx` handled every mouse button as a drag start. It now starts dragging only for the primary button, leaving the context-menu gesture alone. This does not change the chart layout or its primary-button drag behavior.

### 7. Phone status text started from a desktop assumption

`StatusBar.tsx` initialized its narrow-screen state to false and corrected it in an effect. It now reads the media query during initialization, so the first client render uses the right text variant. FRANK uses client rendering here, not server hydration.

### 8. Missing outlook gusts had an unhelpful spoken label

The timeline could announce a missing gust as a dash followed by metres per second. It now says "Gusts not forecast", with a Danish translation. This changes an accessibility label, not the outlook rating or launch-window eligibility.

### 9. Small pieces of dead code and misleading commentary

The cleanup removes an unused normalization interface, an unused Worker location alias/import and a nonexistent test-config include. It also removes the unused package command that deployed a Worker straight to production without the candidate workflow.

Comments now describe the coldest water temperature used in a forecast block, rather than an average, and no longer refer to the deleted water-level planner filter. Client cache-status comments no longer describe a static forecast embedded in the app build. The marine-circuit comment now says it opens after an exhausted busy retry chain, not the first refusal, and the Retry-After comment includes the supported `honored-stop` state.

### 10. The manual's initial focus could escape backwards

The manual initially focuses its dialog container so reading starts at the heading. Pressing Shift+Tab there was not included in its focus-wrap condition, so keyboard focus could leave the modal. `SafetyManualModal.tsx` now wraps that initial backwards step to the final close button. The added interaction regression checks the initial focus and the destination after Shift+Tab.

### 11. Settings help and the in-app manual had stale explanations

The help text now scopes the automatic 80% band to wind, gusts, waves and optional wind sectors. Water temperature uses its own two boundaries. The water-temperature scale no longer labels 0°C as ice. The daylight hint explains its enabled behavior for both launch windows and forecast flags.

The manual now describes hourly forecasts and outlook blocks explicitly. Its gust explanation follows the actual de-duplication rule: hide a gust reason when the surviving mean-wind reason is equally or more restrictive, but keep it when gusts produce the stricter result. The gust caution band itself stays enabled. Gust availability is no longer described as absent from every outlook block: a transition block can still carry a gust, which the code retains and assesses. MET documents gusts as a short-range variable, unavailable beyond 60 hours. [MET data model](https://docs.api.met.no/doc/locationforecast/datamodel.html).

English and Danish strings were changed together, with the replaced keys removed. The prose was simplified and checked against the source code. The source citations and distinctions between published forecast measurements and FRANK's own judgement rules remain.

### 12. A valid Worker URL could break post-promotion verification

The workflow accepts a production base URL with or without a trailing slash. Its health check previously appended `/health` literally, so the trailing-slash form became `//health`, a different route. The verification step now removes the optional trailing slash first. The deployment graph, retry loop and release comparison are unchanged; a workflow regression pins the canonical URL construction.

No dependency was added. No safety threshold, profile, gust factor, wave rule, cron rotation, retry cap or publication-grace rule was changed.

## Release identity

The warm persistence fix changes `worker/index.ts`, a protected model input. Removing unused declarations also touched protected inputs. The working tree therefore advances from `api2-model60` to `api2-model61`, retaining the exact model60 descriptor for rollback.

Production `/health` was read at `2026-09-06T23:39:26.148Z`: it reported model60 and all five locations ready. The retained descriptor therefore corresponds to a deployed generation, not a local-only version.

The model baseline was regenerated with `npm run release:record-model`. No fingerprint was supplied by hand. A generation bump here does not claim that the paddling safety thresholds changed; the protected-file contract also covers persistence and assembly behavior.

## Architecture: what is working well

The broad design is appropriate for this app and its budget. Public visits read prepared forecasts, while one scheduled location refresh absorbs provider failures away from the browser. Pure transformation and safety functions can be tested without calling weather services. Raw ingredients can be reused across assembled generations. The deployment workflow separates uploading, warming, promotion and Pages publication.

```mermaid
flowchart LR
    Cron[One location per scheduled tick] --> Providers[Provider adapters]
    Providers --> Validate[Validate data and completeness]
    Validate --> Raw[Retained raw ingredients]
    Raw --> Assemble[Assemble generation forecast]
    Assemble --> Snapshot[KV assembled snapshot]
    Snapshot --> API[Public forecast route]
    API --> Browser[Browser validation and cache]
    Browser --> Rules[Personal limits and launch windows]
```

The diagram shows the normal data path, not every shortcut. A refresh may reuse existing ingredients or an assembled snapshot, and an authenticated warm can run ingestion for a candidate. Public requests do not start that ingestion.

The release/cache machinery is complex, but much of it has a job: preventing a stale tab from overwriting a newer cache, refusing incompatible payloads, keeping an old page and service worker internally consistent, and retaining a known rollback generation. Calling that code "legacy" is not enough reason to delete it.

### Should a 2,000-line file be split?

Often, yes, but by responsibility rather than line count. A shorter file is not automatically safer.

| Area | Useful extraction boundary | What must stay explicit |
| --- | --- | --- |
| `worker/index.ts` | Route handling, refresh orchestration and heartbeat persistence | Execution deadlines, provider-contact evidence and warm persistence requirements |
| `worker/providers.ts` | MET adapter, DMI discovery/position adapter, warning adapter | Shared event budget and marine busy circuit |
| `worker/health.ts` | Health derivation versus server-rendered status markup | Same source timestamps and escaping on every interpolated value |
| `TimelineBar.tsx` | Pointer/keyboard navigation versus row rendering | Selection state, accessibility announcements and scroll ownership |
| `components.css` | Component-scoped sections or files | Existing tokens, responsive rules and reduced-motion behavior |

Do these as separate behavior-preserving changes with the existing tests kept. A forced hierarchy of classes would add ceremony: most domain work here is a transformation of data, for which typed functions are a good fit. SOLID is useful when it clarifies responsibilities and dependencies; it does not require converting React functions into classes.

## Remaining engineering risks and limits of this review

| Finding | Evidence and consequence | Recommended next step |
| --- | --- | --- |
| The global heartbeat is not an HTTP-health alarm | `worker/health.ts` uses the 10-minute heartbeat threshold for status presentation. HTTP health is governed by storage availability and the per-city 2-hour contact / 3-hour rebuild clocks. A stopped scheduler can therefore remain HTTP 200 while those clocks are still recent. | Decide whether `/health` should also alarm on scheduler age, including a policy for missing heartbeats during first deployment. Do not confuse generation readiness with scheduler liveness. This is a monitoring-policy gap, not proof that the current per-city threshold calculation is wrong. |
| Future heartbeat timestamps can block repair | `isCronHeartbeat` accepts parseable future stamps, while the writer's monotonic guard rejects a real tick older than the stored tick. | Add bounded clock-skew validation and recovery tests before changing the shared heartbeat contract. An invalid stored future timestamp should not suppress real ticks indefinitely. |
| Racing a KV write against a timer does not cancel it | `awaitWithinDeadline` can stop awaiting a non-abortable KV operation. The underlying write may still finish late, or lose its invocation lifetime. | Separate cancellable provider requests from mandatory persistence and explicitly owned background work. Test late completion and candidate readiness, not just timeout rejection. This needs a focused lifecycle change rather than a blanket longer timeout. |
| An unusable manifest cannot repair itself | Corrupt or unknown-schema shared manifests fall back to catalogue requests, but the persistence guard also refuses to replace that state. Forecast correctness fails safe; probe savings may remain disabled. | Design schema-versioned manifest keys or safe replacement of malformed known-schema entries. Never overwrite an unknown future schema just to restore the optimization. |
| Some provider bodies have no byte-size cap | JSON/text reads in `worker/providerTransport.ts` and `worker/providers.ts` can buffer a large response before validation. Timeouts do not cap memory. | Measure normal response sizes, then add per-format bounded readers with malformed/oversized-response regressions. Do not guess a small cap that rejects valid forecasts. |
| Shared KV objects are not transactions | Concurrent writers can read the same old heartbeat/manifest before writing separate updates. Local monotonic checks cannot create KV compare-and-swap. | Keep single-city rotation and current deduplication; add a controlled concurrent-write simulation before deciding whether stronger coordination is worth its cost. |
| Write-volume headroom is an estimate | Throttles bound normal repeated work, but changing failures and recoveries produce extra writes. | Count successful `kv_write` events over representative normal and outage days. This review did not measure a new 24-hour production sample. |
| Public health sampling is not a deployment lock | The cleanup checks improve evidence but cannot exclude an independent deployment between check and delete. | Keep one release workflow active at a time and avoid concurrent manual cleanup/deployment. |
| A green test suite does not prove every UI state | Some source-string tests check implementation shape, not interaction. Several small components/hooks are covered only indirectly. | Replace brittle shape checks with behavioral tests when editing those areas, then delete the redundant check only after replacement coverage exists. |
| Remaining keyboard and spoken-label gaps | The location menu makes all items Tab stops rather than treating the menu as one composite. Missing non-gust readings in the timeline can still be spoken as a dash plus a unit. | Add forward/reverse Tab regressions for menu exit and explicit missing-reading labels in English and Danish. These are follow-up accessibility fixes, not reasons to redesign the layout. |
| Model accuracy is not established by software tests | Completeness and grid-provenance checks validate the data received, not whether one point represents every route in a fjord. | Keep the manual's point-forecast and local-observation caveats. Any new route-specific rule needs evidence and a separate product review. |
| A root custom domain needs more than DNS | `/FRANK/` is fixed in the Vite base, release artifacts, web manifest and PWA tests. That is correct for the current GitHub project URL, but differs from `https://frank.sacha.dk/`. | Before changing the live URL, centralize the build base and verify asset URLs, start URL, service-worker scope and the two-version update test on the new base. No domain setting was changed here. |

No confirmed credential leak was found. Authentication headers and payload bodies are absent from the structured upstream-attempt and KV-write records. There is no DMI API key in the current provider path. Generic error logging still uses `Error.message`, so future code must not construct those messages from credentials, signed URLs or raw upstream bodies. Platform request logging is a separate privacy consideration below.

Smaller follow-ups: the chart's accessibility hint calls the timeline a table; the preparation countdown recreates its interval each second; and the time-bounded DMI maintenance notice becomes removable after its stated September window ends. None warrants removing useful behavior or tests now. The notice was still applicable on the audit date.

No useful regression test was deleted during this audit. The test catalogue in `an.md` explains files and suites; it is not a claim that every individual assertion has been independently certified.

## Current platform constraints

The official limits checked for this audit were 10 ms CPU for a Free HTTP or scheduled invocation, 128 MB memory per isolate, 50 external subrequests and 1,000 internal-service operations per invocation. Network waiting is not CPU time. FRANK's own external-request budget remains 45. [Cloudflare Worker limits](https://developers.cloudflare.com/workers/platform/limits/).

Workers KV Free allows 100,000 reads and 1,000 writes per day; the same-key write rate is a separate limit. There is no new KV counter in this change. [Cloudflare KV limits](https://developers.cloudflare.com/kv/platform/limits/).

Workers Logs Free retains logs for three days with a 200,000-event daily allowance. Keep per-event records small and query them while they are retained. These limits are not evidence of the app's actual daily usage. [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).

## UI/UX suggestions awaiting approval

1. Shorten the always-visible settings introduction on a small phone, with the detailed explanation remaining in the manual. The current text consumes substantial space before the first control. Any shortened version must still say that the automatic headroom band is FRANK's policy.
2. Consider whether the different help entry points should use a more consistent label. A short inline profile explanation and a full manual are different destinations; the user should be able to tell which opens before clicking.
3. Profile the expanded matrix/chart interaction before changing its layout or adding virtualization. The production browser measurement below does not establish that a redesign would improve usability.
4. Clarify the privacy footer's distinction between saved preferences and hosting logs. The app has no advertising tracker, but GitHub records visitor IP addresses and Cloudflare's invocation logs include request metadata. The links labelled "Privacy policies" also include technical logging documentation and DMI data-use terms. A short disclosure and a more accurate link-group label would be clearer. [GitHub Pages data collection](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages#data-collection), [Cloudflare invocation logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#invocation-logs).

No proposed layout, colour, naming or profile change is included in the fixes above.

## Browser and performance evidence

A service-worker-controlled production reload measured an LCP of about 1.50 seconds and CLS of 0.0029. This was one warm Chromium reload, not a cold-load benchmark or real-user percentile. The document had about 1,919 elements, and layout work was visible in the trace. A single mobile Lighthouse navigation scored 100 for accessibility, best practices and SEO; those scores do not cover the settings, drag interactions or every assistive technology.

At 320 px, the settings review found no horizontal overflow and no overlap between the five examined toggle hit areas and eight stepper buttons, including the nested gust switch. An actual Shift+Tab from the manual's initially focused dialog container stayed inside the dialog and landed on the final Close button. Browser-dispatched chart mouse events left dragging inactive for button 2, entered dragging for button 0, and restored text selection on release. This is a handler check, not a physical-mouse/context-menu compatibility test. The app's chart bundle remains lazy-loaded.

## Verification record

| Check | Result |
| --- | --- |
| `npm run lint` | Passed |
| `npm run test -- --maxWorkers=2` | 67 files, 898 tests passed |
| Focused settings/manual/i18n/interaction run after the final outlook-copy correction | 4 files, 25 tests passed |
| Final release-contract/workflow/manual/i18n regression run | 4 files, 38 tests passed |
| `npm run worker:typecheck` | Passed, including Worker and runtime-test TypeScript projects |
| `npm run worker:types:check` | Passed; generated bindings match the configuration |
| `npm run test:worker-runtime` | 7 tests passed in Workerd |
| `npm run release:record-model` and `npm run release:check-contract` | Generated model61 baseline; contract passed for API 2 and five locations |
| `npm run worker:dry-run` | Passed; 249.38 KiB upload, 60.02 KiB gzip; no deployment |
| `npm run build` | Passed, including application/test-project typechecking |
| `npx playwright test --workers=2` | 14 passed, 18 intentionally project-filtered skips; no new skips added |
| `npm audit --audit-level=high` | No reported vulnerabilities in the installed dependency audit |
| `git diff --check` | Passed |

The full suite passed before the last three manual sentences and source-only comment corrections. The changed manual and translation checks were rerun after those sentences; build, end-to-end, Worker and release checks also ran against the final sources. The earlier integration runs caught an outdated generated baseline, a fingerprint-test timeout under contention, and copy assertions loaded during ongoing edits. The baseline was regenerated and the finalized strings retested; no timeout was raised and no unrelated assertion was removed.

The 18 Playwright skips are existing project-selection guards: desktop-only, mobile-only and service-worker-only scenarios are not meant to run in every project. They are not 18 newly ignored failures. This audit did not commit, push, deploy or perform remote KV deletion.

## Reading material

`an.md` is the private explanation of the current implementation, including the API/JSON course, source-to-cache flow, retry/budget tables, release identity, CI/CD, architecture trade-offs and per-file test catalogue. `an2.md` is the private reconstruction guide. `CHEATSHEET.md` collects the commands. They remain ignored by Git, as requested; a normal commit will not publish them.
