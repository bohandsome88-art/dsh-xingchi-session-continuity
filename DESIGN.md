# Xingchi session continuity design

## Goal

Prevent unfinished work on `custom-xingchi` from reaching the gateway's 100-response session ceiling while the current DSH conversation, live Agent, queued inputs, jobs and Agent Teams remain in place.

## Approaches

- **Keep the DSH conversation and rotate its Xingchi request identity:** compact the old request history safely, then send the next request under a new upstream session identity. This preserves local runtime ownership and is the selected approach.
- **Move to a new DSH conversation:** requires handoff at a turn boundary and changes ownership; live jobs, queued work and teams cannot be promised to transfer intact. Out of scope.

A removable Host bundle registers a root compaction service with its inherited automatic hooks disabled. Its unscoped Host listeners can observe Agent events from preset scopes, but the added pre-step listener acts only on `custom-xingchi`; the Agent's existing preset compaction remains available. Host request-header middleware derives a stable Xingchi identity from local Session id and surface replacement generation. Header rotation without compacting would still send the old history; native `/compact` also advances the surface generation, so the plugin's added value is automatic early checkpointing and exact-error recovery.

## Behavior

- Target only provider `custom-xingchi`, even though the bundle's Host listeners can observe Agent events from preset scopes. The inherited automatic compaction hooks stay off; the plugin's own pre-step listener checkpoints only Xingchi requests, and existing preset compaction remains in place for other behavior.
- Before a step, count model output items conservatively and invoke the existing compaction transaction at 80 items, leaving a recent tail. Preserve tool-call/result pairs and the leading system prompt.
- Summarize selected history with one isolated user request. Include original roles and tool records as quoted data; retain the user's intent, latest corrections, exact paths, completed actions, pending work and next action. Keep the original DSH log intact and append the native compact checkpoint.
- Derive a stable Xingchi request identity from the local session and its committed surface replacement generation. A successful checkpoint therefore changes the upstream identity, including after restart.
- On an exact `session_turn_limit_exceeded` failure, allow one safe compaction and retry for that step. Let unrelated 400 errors, cancellation, failed or truncated summaries, and repeated rejection remain terminal.
- Package the behavior as its own Host-only bundle. Its patch inserts the root service while leaving preset compaction rows untouched; inherited automatic hooks stay disabled, and the new pre-step/error listeners act only on `custom-xingchi`. Disabling or removing this bundle removes its row and runtime listeners, restoring the exact lower-layer composition. Do not edit the user's profile patch or DSH source, and do not run install scripts.
- Include Vietnamese/English inventory metadata and an original icon. Keep the package in the workspace; install through the normal plugin manager.
- Disabling or removing the bundle restores DSH configuration and plugin behavior. A compact checkpoint already committed to a Session remains there; the original events remain in the log, but the active surface stays compacted.

## Constraints and limits

- Tested runtime target: DSH `0.2.2-rc.1`.
- The plugin does not create a new DSH chat or transfer Agent/job ownership.
- Xingchi's counter and accepted affinity fields are gateway behavior. The DSH session log and request headers are controllable; an upstream account-wide limit or undocumented gateway rule cannot be guaranteed away.
- Default threshold: 80 response items, with a small configurable surface only if the runtime schema safely supports it; summary output cap: 20480 tokens.

## Acceptance

A real runtime check shows early compaction below the provider ceiling, a fresh stable Xingchi identity after the durable checkpoint, restored-session consistency, safe tool pairing, and bounded handling of exact errors. The live profile shows the intended plugin metadata and active service replacement. No claim of end-to-end Xingchi acceptance without a provider call.
