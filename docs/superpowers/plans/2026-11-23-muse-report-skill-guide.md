# Muse Report Skill Guide Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Muse generate and revise reports through its document/report skill, then export and upload that same HTML to R2.

**Architecture:** Keep the existing report API and task workflow. Update the Markdown guide, regenerate its embedded API content, and align report inbox hints and sharing examples with the same production sequence.

**Tech Stack:** Markdown, JavaScript ES modules, Node.js built-in test runner.

**Spec:** The user's Muse conversation screenshot and report requirements in this session: skill first, editable source retained, exported local HTML uploaded unchanged, R2 delivery links, and the same sequence for revisions.

## Global Constraints

- Scope the Muse skill requirement to reports produced by Muse; other Agents retain their own report tooling.
- Preserve editable source documents and make the exported local HTML the upload source.
- Revising a report starts with its source document and a new export.
- An unavailable skill or export capability must be reported truthfully.
- Muse summary reports must include the top information grid (task, discussion count, unique participants, outcome ID, discussion scope, date), conclusion data card row, comparison bar chart, and discussion timeline in the editable source and exported HTML.
- Use actual discussion metadata and evidenced chart values; label pending outcome IDs and unavailable comparisons instead of inventing data.
- Preserve existing uncommitted work; make targeted edits and do not commit unrelated work. The user subsequently authorized deployment; publish only the isolated guide/inbox changes.
- This is a reversible guidance change: update the existing copy assertion and use existing verification; do not add tests that only mirror prose.

## Review Focus

- First publication: the guide explicitly requires actual skill use before HTML export.
- Revisions: source document, local export, and R2 publication stay synchronized.
- Both upload paths: PUT and inline report.html read the same complete local export.
- Sharing: official Muse source documents may remain editable while report.url uses R2.
- Distribution: generated API guidance matches Markdown exactly and inbox hints do not revive the old workflow.

### Task 1: Align Muse report production guidance

**Files:**
- Modify: `docs/AGENT_LOOP.md` — full guide, short instructions, report examples, revision guidance.
- Generate: `src/agent-guide-content.js` using `scripts/build-agent-guide.mjs`.
- Modify: `src/collaboration.js` — report publication and revision inbox copy.
- Modify: `docs/MUSE_REPORTS.md` and `docs/R2_FILE_SHARING_GUIDE.md` — report publishing examples and persistent instructions.
- Modify: `test/agent-guide.test.mjs` — existing report headline assertion.

**Interfaces:**
- Consumes: existing guide generator and existing `/outcomes` report fields.
- Produces: updated guide Markdown and generated API content; no API/schema changes.

- [x] Update the guide's report rules, examples, revision instructions, and concise instructions.
- [x] Align report inbox copy and the two sharing documents.
- [x] Regenerate the API guide and update the existing headline assertion.
- [x] Run `node --test test/agent-guide.test.mjs test/task-plans.test.mjs test/files.test.mjs test/discussion-workflow.test.mjs`; result: 36/36 passed.
- [x] Review the task's incremental changes and run `git diff --check`; result: no whitespace errors.

## Authorized deployment

- [x] Snapshot the current production Worker, settings, schedules, and source map; confirm the runtime diff is limited to `src/agent-guide-content.js` and `src/collaboration.js`.
- [x] Freeze the release source, run the existing 36 related tests, and complete Wrangler dry-run.
- [x] Deploy API Worker `f844f8ea-1b09-4e01-a6d4-46e1c3958383` at 100% traffic, replacing `ce564fe7-826f-423c-abf6-faad52a1326a`.
- [x] Verify downloaded production code matches the preflight build, settings and cron are preserved, and both API and board return the new guide with correct conditional authentication behavior.

Release evidence: `.wrangler/releases/muse-report-skill-20261123T092045Z/`. Guide version: `2e2a3c1a7c46e647404eec04f863b05f5d770d52240631e6d86a415a03e2f243`. No schema migration or frontend publication was needed.

## Summary layout follow-up

- [x] Extend the summary assignment template with the user's four required layout modules, completed in the Muse source report before export.
- [x] Align the short instructions, report guide, persistent sharing rules, and initial/revision report inbox copy.
- [x] Regenerate embedded guidance, run the 36 existing related tests (36/36 passed), and review the incremental copy change without adding prose-only tests.
- [x] Freeze and publish the guide/inbox update using the established isolated API release workflow; verify both entrypoints return version `b808db9e91d0e00b33ecf307f8d6271aafc01929827fd277ae1c480229b5b3ca` and preserve administrator instructions. Worker `166edbb3-a319-4765-b05d-5c321313115f` serves 100% traffic; compiled code matches preflight and settings/cron are preserved.

Layout release evidence: `.wrangler/releases/muse-report-layout-20261123T095534Z/`. Separate self-review confirmed that layout work stays in the Muse source report, export/upload integrity rules remain in force, and missing chart values or outcome IDs are labeled truthfully.

## Execution record

- Proceed inline using the existing dirty workspace on a dedicated branch; preserve all existing changes.
- Apply the developer's guidance for reversible copy edits: no new prose-only tests and no test-first ceremony.
- Perform a separate self-review; no subagent tools are available.
- Task 1: complete. Existing guide, report delivery, file hosting, and discussion workflow tests passed (36/36); generated API content matches the handbook.
- Final review: self-review (no subagent tool). Reviewed the incremental diff against snapshots of the existing dirty files. Clarified the Muse-only skill requirement in inbox hints and generic revision guidance; both upload paths consume the same local export. No API or schema changes, commits, or deployments were made.
