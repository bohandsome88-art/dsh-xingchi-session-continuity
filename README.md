# Xingchi Session Continuity

**Package: `@bohandsome88-art/xingchi-session-continuity` · Release: 1.0.5**

**English** | [Tiếng Việt](https://github.com/bohandsome88-art/dsh-xingchi-session-continuity/blob/main/README.vi.md) | [简体中文](https://github.com/bohandsome88-art/dsh-xingchi-session-continuity/blob/main/README.zh-CN.md)

This bundle adds automatic checkpoints for the `custom-xingchi` provider within the current DSH conversation. Before each step, if the visible history contains at least **88 assistant output items**, the plugin selects a safe prefix to summarize and keeps about **22 recent items**. Each non-empty text block, reasoning block, and tool call is counted separately; each assistant message contributes at least one item. This is a conservative local estimate, not a measurement of the gateway's actual counter.

The plugin preserves the system prompt at the beginning of the history and never splits a tool call from its result. Safe boundaries can require keeping more than 22 items; if no suitable prefix exists, no checkpoint is created. The Agent, Session, ongoing work, and Agent Teams ownership stay in the current conversation. The original event log remains intact; the checkpoint replaces the corresponding part of the surface used for the next request.

## Summaries and request affinity

The plugin calls DSH's `BasicCompactionEngine.summarize(input, agent, signal)` directly with the original replay input, real Agent, and original Session. DSH replays the system prompt, messages with their original roles, tool schemas, and `session.toolHistory()`, then adds its native compaction instructions. The history is not serialized into JSON inside a single user message.

Each summary call gets a fresh `randomUUID()` as the LLM request's `sessionId`. On the Xingchi/Responses route under test, this UUID is passed to `prompt_cache_key` and four headers: `x-session-affinity`, `x-session-id`, `x-opencode-session`, and `x-opencode-session-id`; `x-client-request-id` is preserved. Normal conversation requests use stable affinity derived from the Session id and `surface.replaceGeneration`, so a committed checkpoint changes the affinity and restoring the Session preserves the resulting value.

The summary output limit is normalized to **65536 tokens** in both the general configuration and each model policy, without mutating the caller's configuration object. This is a requested ceiling: pi-ai can reduce the budget to fit the remaining context, and the gateway can still reject it. Only output with an explicit `stop` finish is accepted. Reasoning may accompany valid text: native `rawOutput` retains both, but the checkpoint stores only the text. A `max-tokens` or `tool-calls` finish, missing finish, stream error, or summary that fails native validation never commits a checkpoint.

## Compatibility and cancellation

Version **1.0.4** declares neither `engines.dsh` nor a DSH peer dependency, so Plugin Manager does not block installation based on the DSH version number. Verified runtimes are the official Harness CLI **0.2.2-rc.1**, **0.2.2-rc.4**, and the existing dsh-go rc.1 build; dsh-go is not required on official Harness. Checks ran on Node.js **24.22.1**; rc.4 requires Node.js **>=24.9.0**. The plugin loads BasicCompactionEngine from the actual CLI entry, then resolves dependencies from Basic, so transitive dependencies do not need to be hoisted to the CLI. The built/packaged CLI is the verified execution path; unbuilt source launchers and other embedded hosts have not been tested.

Official Harness has no `dshGoRecall`, so the plugin skips that extension. On dsh-go, if the export is present, it must be a complete v1 extension; the plugin preserves its guards and the original Session used for checks. A present export that is malformed, lacks methods, or has the wrong version causes activation to fail.

**Internal dependency:** the fix for cancellation immediately after a summary completes uses the undocumented `regionDependencies()` API in `@deepseek-ai/dsh-compaction-basic` **0.2.2-rc.1 and 0.2.2-rc.4**. Each `compactRegion` call gets its own receiver and wraps the token meter to check the signal immediately after native stability measurement, before the synchronous commit. This prevents surface replacement when a turn is cancelled or the plugin is unloaded after the summary resolves. This flow must be checked again when upgrading DSH; untested versions are not blocked by version number, but still need compatible APIs and commit ordering.

The caller's signal is combined with the plugin's lifetime signal. Manual `compactNow` passes the combined signal into native maintenance and preserves `sourceCommandId`; cancellation before commit can record a pair of failed compaction events while leaving the surface intact. The fetch layer applies only within the summary scope, rechecks recall/cancellation immediately before sending, and rejects redirects; original guard errors are preserved. Cancellation or storage errors after commit do not undo a committed checkpoint.

## Install from GitHub or the plugin market

This is a Host Cordis bundle. The steps below apply to **Harness Web → Plugins** on the official CLI or dsh-go; verified versions are listed in the compatibility section. Official Harness does not require dsh-go. The native dsh-go plugin installer has not been verified.

### Package name and migration

Since **1.0.5**, the package name is **`@bohandsome88-art/xingchi-session-continuity`**, using the author's GitHub username as its scope. Installation still uses GitHub or a local path; no npm publication is required. The compaction implementation is unchanged from 1.0.4.

If a release older than **1.0.5** is installed, uninstall that old bundle through **Plugins** before installing the new one. This is a package identity change, so installing 1.0.5 does not replace the old dependency automatically. Both use the same Loader row id; keep only one bundle installed. Committed checkpoints remain in their Sessions. Existing id-only row overrides still apply; overrides qualified by the old package name must be updated, and a retained `disabled: true` override can keep the new row disabled.

### Direct GitHub installation

Open **Plugins → Install plugin** and enter the GitHub spec with its prefix:

```text
github:bohandsome88-art/dsh-xingchi-session-continuity
```

To pin the renamed **1.0.5** release, enter `github:bohandsome88-art/dsh-xingchi-session-continuity#v1.0.5`. A full URL, `https://github.com/bohandsome88-art/dsh-xingchi-session-continuity`, also works, and `#<commit>` pins a commit. The bare string `bohandsome88-art/dsh-xingchi-session-continuity` is not a valid Plugin Manager spec. This installs directly from GitHub and does not require npm.

### Plugin market (Discover)

If the profile has no **Discover** tab, enable the optional `@deepseek-ai/dsh-experimental-plugin-market-bundle`. In **Plugins → Discover → Add index source**, add this index URL:

```text
https://raw.githubusercontent.com/bohandsome88-art/dsh-xingchi-session-continuity/main/market/index.json
```

Choose **Xingchi session continuity → Install** for **`@bohandsome88-art/xingchi-session-continuity`**. The separate legacy entry retains versions 1.0.2–1.0.4; use the entry with the package name above for 1.0.5 onward. The market index uses a Git source pinned to a commit and still installs through Plugin Manager; it is not an automatically listed public DSH marketplace entry.

### Local installation

Use DSH's Plugin Manager to install the bundle from the source directory's absolute path. No `npm install` is needed: the bundle uses packages already present in DSH and declares no install scripts. Local installation links to this directory, so keep it in place until the bundle is uninstalled.

The bundle adds a separate Host row with `isolate.compaction: true` and keeps inherited `auto` disabled to avoid registering an existing service twice. Compaction rows at the root/Agent preset and the `/compact` command continue to use the native engine. The plugin's 65536-token configuration and fresh UUID apply to summaries performed by the Xingchi engine, without changing those native engines' configuration. Plugin Manager can enable, disable, or uninstall the bundle; removal detaches its listeners/header rewriting and cancels pending summaries.

The fetch wrapper is not guaranteed to cooperate with every other wrapper: an asynchronous wrapper holding an earlier dispatcher may still send after the last guard has run if recall state changes while it waits; out-of-order unloading may leave behind or restore an inactive dispatcher. The bundle does not directly modify DSH source or profile files.

## Retry, persistence, and verification limits

An error with the exact code `session_turn_limit_exceeded` can be recovered at most once per turn/step. The plugin requests a retry only after a new checkpoint exists, flush returns exactly `true`, and the turn remains uncancelled. Other 400 errors, summary failures, cancellation, and failed flushes do not authorize a recovery retry. When an automatic pre-step checkpoint fails, the plugin logs a warning and lets the turn attempt its normal request if the turn's signal has not been cancelled.

The native transaction commits before the flush requested by the plugin. If flush throws or returns `false`, the checkpoint may already have replaced the in-memory surface without being fully persisted to disk; the plugin does not roll it back or request a limit-error retry in that case.

From the source directory, set `DSH_TEST_ENTRY` to the **actual CLI `lib/bin.js` of the DSH version being tested**:

```sh
export DSH_TEST_ENTRY=/path/to/@deepseek-ai/dsh/lib/bin.js
node --check index.js && node --check check.mjs && node --check wire-check.mjs
node compat-check.mjs
node check.mjs
node wire-check.mjs
```

[compat-check.mjs](./compat-check.mjs) checks dependency loading without hoisting and six recall-export states. [check.mjs](./check.mjs) uses real Cordis and Session instances with mocked LLM, token meter, and flush. [wire-check.mjs](./wire-check.mjs) defaults to testing the actual implementation with real Agent/Session instances, DSH services, pi-ai, and the installed OpenAI SDK; credentials and HTTP responses are mocked, and redirects use a loopback server. The `--independent` mode is only for the experimental dsh-go bridge, does not replace results from the actual implementation, and is not an official Harness compatibility check. All three checks must pass against the final source before claiming the local regressions pass.

Version **1.0.4** retains the 1.0.3 implementation and removes the DSH version restriction from metadata. Strict package-layout, behavior, and production-wire checks passed again on official rc.4; behavior and recall-wire checks also passed on the existing mobile build. Local installation, the `active` state, and disable/enable through rc.4 Plugin Manager all passed while preserving the native engine. The real compatibility evaluator accepts the new manifest with simulated prerelease and future version numbers; this tests metadata only, not alpha runtimes, and does not guarantee that every DSH version will work.

Installation from the GitHub `v1.0.4` tag and through Discover with the public index both passed on two separate clean rc.4 profiles: version, implementation hash, metadata/icon, `active` state, disable/enable, and uninstall were verified; the Agent and native engine were preserved. Discover selected **1.0.4**, pinned commit `498877558105dc24c19b79ad0b3e08ef68780a4d`, and declared no DSH version restriction. The official Discover parser validated the index; historical entries were unchanged. Public tag/ref and resource-hash checks also passed. These checks used temporary profiles isolated from the profile in use.

Version **1.0.3** passed behavior and production-wire checks on the official CLI **0.2.2-rc.1**, **0.2.2-rc.4**, and the existing dsh-go rc.1 build. On official Harness, summaries and native commits work without the dsh-go extension; recall checks still run on the mobile build. Strict package-layout checks and independent review also passed. Local Plugin Manager installation on a clean rc.4 profile returned `application: applied`, an `active` row, English/Vietnamese metadata, and an icon. Disable/enable both applied successfully, cancelled the old lifetime, recreated the Xingchi instance, and preserved the native engine in the `standard` preset. Installation from the GitHub `v1.0.3` tag and through Discover with the public custom index also passed on two separate clean rc.4 profiles. Both checks confirmed the version, implementation hash, metadata, `active` state, enable/disable, and successful uninstall; the Agent and native engine were preserved. Discover selected the compatible version and pinned commit `65384466dab7c09311b8683ef1d764f7cd60cc0c`. Installation checks used temporary profiles isolated from the profile in use; inventory data does not verify how the UI renders.

Checks using mocked LLM/HTTP do not prove that the real Xingchi gateway accepts a fresh session, the 65536-token budget, the 100-item limit with native replay, or a batch of multiple tool calls. Summary replay still contains assistant/tool turns; changing the UUID does not shorten that request. Actual disk durability and interaction with other fetch wrappers remain unverified end to end.
