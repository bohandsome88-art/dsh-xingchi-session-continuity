# Xingchi session continuity design

## Goal and scope

Keep unfinished `custom-xingchi` work in the current DSH conversation by checkpointing an old history prefix and rotating the upstream request affinity before the gateway's reported 100-item ceiling. The live Agent, original Session, queued inputs, jobs and Agent Teams retain their existing ownership. The bundle does not create a replacement conversation or migrate runtime objects.

A removable Host row registers one `BasicCompactionEngine` subclass with inherited automatic hooks disabled (`auto: false`) and its own `compaction` service realm (`isolate.compaction: true`). Its unscoped Host listeners still receive agent-scoped pre-step and exact-error events for `custom-xingchi`. Existing root/Agent preset engines and `/compact` routing remain native; their summaries do not acquire the private Xingchi engine's UUID, finish validation or token policy. The implementation is in [index.js](./index.js), and the insertion-only bundle patch is [cordis.patch.yml](./cordis.patch.yml).

## Threshold and safe selection

The current constants are **88 assistant output items**, **22 retained items**, and a **65536-token summary cap**. They are fixed implementation values, not new user-configurable controls.

- Count each non-empty assistant text block, reasoning block and tool-call block separately, with a minimum of one item per assistant message. User messages and tool results do not add to this local counter.
- Before a Xingchi step, attempt compaction when the visible Session surface reaches at least 88 items. A matching pressure-compaction call also uses this item policy.
- Walk backward to retain at least 22 items when available, keep the leading system message outside the replacement, and move the boundary backward until native tool pairing is balanced. A large tool batch can require retaining more than 22 items. If there is no non-empty safe prefix, return without compacting.
- Use the native transaction to validate the region, open/close the compaction bracket, reject changed surfaces, and require a replacement smaller than the selected history. Original events stay in the log. The checkpoint cites the native start/summary records and selected source events; only the active surface is replaced.

The counter is a conservative local estimate. Adapter serialization, a single large parallel-tool response, or gateway-specific accounting can exceed the assumed headroom. Native replay and a new affinity value do not guarantee acceptance of an oversized summary request.

## Native summarization and request identity

Delegate to the installed public `BasicCompactionEngine.prototype.summarize` with the exact original `input`, real Agent and original `agent.session`. Use a per-call engine/context receiver and a local LLM facade; do not clone or proxy the Agent/Session, mutate shared services or config, copy the native compaction instruction, or replace native replay with flattened JSON.

The native engine constructs the replay prefix from the system head, selected messages and request-header tool schemas. Its summarizer appends the native compaction instruction, supplies `agent.session.toolHistory()`, and produces native summary metadata including raw output and usage. The wrapper forwards those semantics and captures the terminal finish. A summary must finish explicitly with `stop`; nonempty text is required, and reasoning may accompany it (preserved in `rawOutput`, excluded from the checkpoint's text-only `summary`). Native `max-tokens` truncation errors, `tool-calls`, missing finish, stream failures and cancellation must reject. Empty, unsupported or insufficiently smaller summaries remain subject to native validation.

Normalize `maxTokens` to 65536 for the plugin's global config and every model policy before native validation/freezing, using detached objects so the caller's config is unchanged. This is the requested cap and recorded native summary metadata. The installed pi-ai simple-options path may lower the actual request budget to fit remaining context; model metadata and fake-wire checks do not establish the real gateway's accepted output limit.

Each summary invocation gets a fresh `randomUUID()`. Keep the native options containing the original Session id for recall checks, and change only the copy dispatched to the real LLM to use the UUID as `sessionId`. For Xingchi/Responses, the adapter carries it into `prompt_cache_key` when caching is enabled and into these four affinity headers:

```text
x-session-affinity
x-session-id
x-opencode-session
x-opencode-session-id
```

Preserve `x-client-request-id`. Ordinary Xingchi conversation requests use a deterministic opaque affinity derived from `(session.id, session.surface.replaceGeneration)`. A committed checkpoint changes that affinity; restoring the same Session and generation reproduces it. Summary UUIDs are separate and never reused across wrapper invocations.

## Fetch admission and cancellation

Run the native summary, including async stream iteration, inside an `AsyncLocalStorage` scope. A stable per-service owner token identifies the scope across Cordis traceable receivers. The scope retains the original Agent, original native options, UUID, combined signal, observed finish and original guard error.

On dsh-go with a complete v1 recall extension, the scoped global-fetch dispatcher performs `beforeFetch` with the original options, then synchronously rechecks `denyAuxiliary` against the original Session, `guardLlm`, `guardFetch` and the signal before calling the captured fetch with `redirect: 'error'`. There is no intervening await after those final synchronous checks. This protects manual summaries without a current Agent initiator and recall changes during credential resolution or the `beforeFetch` continuation gap. Preserve the original recall error through SDK error conversion. Official Harness has no `dshGoRecall` export, so only the extension-specific calls are skipped there; cancellation and redirect refusal still apply. A present export, including `undefined` or `null`, must expose version 1 and all four methods or activation fails. Unscoped fetch calls pass through unchanged.

Combine each caller signal with a plugin lifetime signal. Manual `compactNow` forwards the combined signal and `sourceCommandId` to native maintenance, preserving native selection, lifecycle and persistence; caller cancellation or unload before commit closes a failed bracket without replacing the surface. Unload aborts pending summaries and removes the plugin's event/header hooks; it restores the captured global fetch only if its dispatcher is still the outermost wrapper.

**Wrapper limit:** an unrelated async fetch wrapper that captured this dispatcher earlier can resume after its own await and physically dispatch after the final guard, even if recall protection changes in between. Out-of-order unload can also leave or restore an inactive transparent dispatcher. Arbitrary wrapper-stack cooperation is not guaranteed.

The installed native automatic `compactRegion` transaction does not recheck cancellation after summary resolution in the same way as its manual path. To cover that gap, the override creates a **per-operation `compactRegion` receiver** with a wrapped meter returned by `regionDependencies()`. `measure` forwards to the real meter and then checks the combined signal. Native stability validation calls that meter immediately before its synchronous commit, so a caller cancellation or plugin unload after summary resolution rejects before surface replacement. `estimateMessage` continues to use the original meter. No shared meter, Session method or prototype is patched by this repair.

**Compatibility dependency:** `regionDependencies()` is undocumented runtime machinery in installed `@deepseek-ai/dsh-compaction-basic` **0.2.2-rc.1 and 0.2.2-rc.4**. Both versions were checked for the required dependency shape and final synchronous meter→commit ordering. Reinspect and rerun the cancellation regressions when upgrading DSH; installation is not restricted to those tested versions. A pre-commit failure can append a closed failed compaction bracket while leaving original surface nodes intact. Cancellation after a successful synchronous commit does not roll back that commit.

## Recovery and durability

On the exact `session_turn_limit_exceeded` code, allow at most one recovery attempt per Agent turn/step. Accept the direct failure code or the exact JSON code inside the installed adapter's HTTP-400/`INVALID_REQUEST` envelope; prose mentioning the code is insufficient. Recovery requests retry only after `compactPrefix` advances the generation, `ctx.sessions.flush(session)` returns exactly `true`, and the turn signal remains live. Unrelated failures, repeated limit errors, failed or incomplete summaries, cancelled operations and unsuccessful flushes do not authorize retry.

The native automatic transaction commits before the plugin's durability flush. A thrown flush or `false` result may therefore leave an in-memory checkpoint whose disk persistence is unconfirmed. Keep native state and source events rather than invent rollback events, and do not request recovery retry. A later cancellation also cannot undo a checkpoint already committed. A failed pre-step checkpoint logs a warning and lets the ordinary request proceed unless the caller's turn signal is aborted; it is not a guarantee of continuation past the gateway limit.

## Distribution and lifecycle

Resolve Basic from the real built CLI entry, then resolve compaction/LLM/Session peers from Basic's package context rather than assuming CLI-root hoisting. Use installed DSH packages, Node built-ins and no install scripts or new dependencies. Unbuilt source launchers and non-CLI embedding are outside the tested loader path. The bundle patch adds only its own Host row and leaves lower-layer root/preset rows untouched. Disabling/removing that row reverses the bundle's composition change and runtime hooks. Already committed checkpoints and their compacted surfaces remain in their Sessions after removal, with original events retained in the log.

Version **1.0.4** removes the DSH version allowlist: neither the bundle manifest nor its Discover version declares `engines.dsh` or a DSH peer dependency. Installation is not gated by the DSH version number, including prereleases. Compatibility still depends on the installed native APIs and, when present, the complete v1 recall extension. Official rc.1/rc.4 and the existing mobile rc.1 build are the verified runtime baselines, not an exhaustive support list. A separate custom Discover index at `market/index.json` pins the release's full Git commit; adding that source is required for its market entry to appear. The native dsh-go installer is outside the verified distribution path.

Version **1.0.5** renames the package to `@bohandsome88-art/xingchi-session-continuity` without changing the compaction implementation or adding DSH version requirements. The Loader row id remains `xingchi-session-continuity`. Migrate by removing `@local/xingchi-session-continuity` through Plugin Manager before installing the new identity; do not select both bundles. Id-only overrides continue to apply, including `disabled: true`; old-name-qualified overrides need updating. Keep old Discover version records under the old package name and publish only 1.0.5 under the new name with its own immutable commit. Existing release tags and committed Session checkpoints remain unchanged.

Local installation links the source directory, so the directory must remain available until removal. English/Vietnamese metadata and the icon are exported by [package.json](./package.json). Design and check files are source-review resources; the package's `files` list does not ship them all.

## Verification and acceptance limits

Run from the source directory with the real built DSH CLI entry:

```sh
export DSH_TEST_ENTRY=/path/to/@deepseek-ai/dsh/lib/bin.js
node --check index.js && node --check check.mjs && node --check wire-check.mjs
node compat-check.mjs
node check.mjs
node wire-check.mjs
```

[compat-check.mjs](./compat-check.mjs) imports the production plugin in separate processes with a synthetic strict package layout. It requires Basic-owned peer resolution, accepts absent/complete-v1 recall and rejects present-undefined/null/partial/unknown-version exports.

[check.mjs](./check.mjs) loads the shipped YAML through the actual Loader beside a native compaction instance, checks scoped pre-step/error/header hooks and native service preservation after removal, then uses real Cordis/Session with fake LLM, meter and flush services to check thresholds, native replay, policy normalization, source retention, restored identity, safe tool boundaries, exact-error recovery, false/throwing flushes, finish rejection, cancellation and unload. Its persistence assertions exercise the protocol rather than real disk durability.

[wire-check.mjs](./wire-check.mjs) defaults to the production class and uses actual `ReactLoopAgent` instances, original Sessions, native DSH services, pi-ai and OpenAI SDK with fake credentials and HTTP responses. Its scope includes UUID/header/cache propagation, replay/tool identity, recall denial at fetch admission, concurrent scopes, HTTP failures, cancellation, native commit metadata and unload. A loopback HTTP server checks redirect refusal. `--independent` evaluates a candidate bridge only and is not production acceptance evidence. Require a fresh successful default-mode run after the final implementation/test edits; a prior candidate-bridge pass or a suite still being expanded does not provide signoff.

Version 1.0.4 leaves the production implementation unchanged and removes DSH version requirements from installation metadata. Fresh strict-layout, behavior and production-wire checks passed on official rc.4; behavior and recall-wire checks also passed on the existing mobile build. Local installation, active inventory and disable/enable through the actual rc.4 Plugin Manager passed while preserving the native engine. The actual compatibility evaluator accepted the new manifest against synthetic prerelease and future version strings; this checks metadata policy only and is not alpha runtime testing or a guarantee of arbitrary DSH runtime compatibility.

Public GitHub tag `v1.0.4` and Discover/custom-index installations passed on separate clean rc.4 profiles: version and implementation hash, metadata/icon, active inventory, disable/enable and uninstall, preserving the native Agent and engine. Discover selected 1.0.4 pinned to `498877558105dc24c19b79ad0b3e08ef68780a4d` without a DSH version requirement. The official Discover parser validated the unrestricted entry and unchanged historical entries. Public ref/tag and resource-digest verification also passed. These installation checks use isolated temporary profiles, separate from the user's live profile.

Version 1.0.3 passed the final behavior and production-wire suites on official CLI 0.2.2-rc.1, official CLI 0.2.2-rc.4 and the existing mobile rc.1 build. Official runtime checks exercise native summary and commit without dsh-go; mobile recall regressions remain enabled. Strict peer-resolution/export checks and independent source/native-seam review also passed. Local Plugin Manager installation into a clean rc.4 profile returned `application: applied` with an active row, English/Vietnamese metadata and icon data. Disable/enable applied, aborted the old lifetime, replaced the private engine and preserved the native engine in the `standard` preset. Public GitHub tag `v1.0.3` and Discover/custom-index installations also passed on separate clean rc.4 profiles: version and implementation hash, metadata, active inventory, disable/enable and uninstall, with the native Agent and engine preserved. Discover selected the compatible version pinned to `65384466dab7c09311b8683ef1d764f7cd60cc0c`. Installation checks use isolated temporary profiles, separate from the user's live profile. Inventory data does not establish rendered inventory appearance.

Real Xingchi requests, the gateway's exact 100-item accounting with native replay and large parallel batches, the live 65536 budget, real disk durability, and arbitrary fetch-wrapper cooperation remain unverified end to end. Do not claim a complete solution to an upstream account-wide or undocumented gateway policy without a real provider check.
