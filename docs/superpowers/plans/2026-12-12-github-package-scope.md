# GitHub package scope

## Goal and constraints

Rename the current Host bundle to `@bohandsome88-art/xingchi-session-continuity` in release 1.0.5. Keep production behavior, the Loader row id, native compaction, and unrestricted DSH metadata unchanged. Preserve historical release tags and the old catalog version records. Use official DSH 0.2.2-rc.4 for executable runtime checks. Existing user requests authorize repository/release updates; no npm publication.

## Task 1: Rename and document

Update package identity/version and the module name in the insertion patch. Update English, Vietnamese, and Chinese installation instructions, including removal of the old bundle before installing the new one. Keep historical verification claims tied to their original versions. Add the migration rule to the existing design notes. Reuse the real Plugin Manager smoke test with assertions for the new identity.

Expected: before edits, the new-identity installation assertion fails; after edits, a packed manifest and Loader row use the new identity, and the production implementation digest is unchanged.

## Task 2: Verify migration and review

Run existing strict-layout, behavior, and production-wire checks on official rc.4. In an isolated clean rc.4 profile, install old v1.0.4, remove it through Plugin Manager, install the new local bundle, and verify one active Xingchi row with the original Agent/native engine preserved. Run a fresh whole-change review before integration.

Expected: all suites and the real migration pass; the old package is absent after migration, and DSH metadata has no new version gate.

## Task 3: Publish and install

Commit/tag 1.0.5; add a separate new-name Discover record pinned to that immutable commit while retaining all historical old-name versions. Mark the old record clearly as legacy. Fast-forward the authorized repository and publish a trilingual GitHub Release with three README attachments. Verify public GitHub/Discover installation in isolated official rc.4 profiles. Replace the live old bundle with the verified new release through Plugin Manager and inspect its active name/schema.

Expected: public refs, packed resources, new catalog identity, GitHub/Discover installation, removal lifecycle, and live runtime identity match 1.0.5. Never claim live activation when a manager result requires restart.
