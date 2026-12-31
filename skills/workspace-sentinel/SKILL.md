---
name: workspace-sentinel
description: Use when starting, editing, or finalizing a software project or a content artifact such as a PPT, document, image, table, PDF, or HTML page in DeepSeek Harness. Keeps temporary output in task scratch and applies explicit, user-confirmed cleanup rules.
---

# Workspace Sentinel

Manage the current DSH task workspace with deterministic CLI commands. The plugin records files created by DSH's `write`, `edit`, `apply_patch`, `pwsh`, and `bash` tools automatically; this Skill decides the task mode, registers final artifacts, and runs the approved finalization protocol.

## Resolve Paths

The `<skill_resources>` block above names the plugin root as the base directory for this skill. Use it as `ROOT`; the CLI is `<ROOT>/src/cli.js`.

Use this installation's plugin data directory, already resolved by the running plugin: `{{DATA_DIR}}`. Set these conceptual values for every command:

```text
ROOT=<plugin root from skill_resources>
DATA={{DATA_DIR}}
CLI=<ROOT>/src/cli.js
```

Every command prints one JSON object. Stop and report the error code when `ok` is false. Never use `rm`, `rm -rf`, `del`, manual glob deletion, or a shell pipeline as a substitute for the CLI.

## Start the Task Early

Call once, before generating the bulk of the work:

```text
node "<ROOT>/src/cli.js" start --data-dir "<DATA>" --root "<task root>" --mode <software|artifact|audit>
```

- `software`: a runnable application, service, CLI, library, or buildable project.
- `artifact`: PPT, document, image, table, PDF, HTML, or similar content deliverable.
- `audit`: unclear task or unsupported environment. It may inspect but never delete or quarantine workspace files.

If DSH exposes the session ID to you, append `--session "<session id>"`. When it does not, omit the flag: the plugin associates the only active task under the same working directory automatically. If multiple active tasks share one root, the plugin stays unattached and files remain unknown rather than being attributed to the wrong task.

Use the returned `scratchDir` for extraction, previews, temporary renders, intermediate scripts, and working copies. Do not write these in the task root.

Files that already exist before `start` become baseline files and are never permanent-deletion candidates. Files created by tools on a non-local execution host are not observed by this plugin and remain unknown.

## Artifact Workflow

1. Register candidates and the exact intermediate-delete list:

```text
node "<ROOT>/src/cli.js" artifact-plan --data-dir "<DATA>" --task "<task id>" --file "<plan.json>"
```

`plan.json`:

```json
{
  "candidates": [
    { "path": "/absolute/final-a.pptx", "support": ["/absolute/required-theme.dat"] },
    { "path": "/absolute/final-b.pptx", "support": [] }
  ],
  "intermediates": ["/absolute/draft.tmp"]
}
```

2. One candidate is selected by the Agent automatically. With multiple candidates, ask the user which version to keep and wait. Never choose for them. Then record their choice:

```text
node "<ROOT>/src/cli.js" select-final --data-dir "<DATA>" --task "<task id>" --path "<chosen absolute path>" --by user
```

3. Finalize before the final response when the choice is resolved:

```text
node "<ROOT>/src/cli.js" finalize --data-dir "<DATA>" --task "<task id>"
```

Only observed current-task creations or plugin scratch can be permanently deleted. Files that are preexisting, unknown, changed after planning, protected, or linked remain and appear under `skipped`. Report both deletion and skipped counts without hiding the irreversible nature.

## Software Workflow

Do not finalize merely because a reply ends. Wait until the user explicitly says the project is complete and asks to minimize the workspace or equivalent.

1. Build a plan JSON in the scratch area. Include:

- `description`
- `keep`: exact runtime files/directories
- `quarantine`: exact source, test, documentation, or VCS paths to recoverably move
- `verification`: either `{ "kind": "exit", "command": ... }` or `{ "kind": "long-running", "start": ..., "ready": ... }`
- `cloud`: `{ "intent": "none" }` or `{ "intent": "required", "destination": "...", "readback": ... }`

Every command uses an argv array, an explicit `cwd`, and a finite `timeoutMs`. Never provide a shell string.

2. Create the plan:

```text
node "<ROOT>/src/cli.js" software-plan --data-dir "<DATA>" --task "<task id>" --file "<plan.json>"
```

3. Present the plan to the user: keep list, quarantine list, start/readiness behavior, cloud destination, and `plan.digest`. Explain that quarantine is recoverable but purge is permanent. Only after the user explicitly approves the exact plan call:

```text
node "<ROOT>/src/cli.js" approve-plan --data-dir "<DATA>" --task "<task id>" --plan "<plan id>" --digest "<plan digest>"
```

If the plan changes, its digest changes and the old approval becomes invalid. Never fabricate approval. When you run the CLI `finalize` command through a DSH shell tool, the plugin asks the user for approval again before it runs.

4. If `cloud.intent` is `required`, upload only through the tool and destination the user authorized. Then either run the readback command already embedded in the approved plan:

```text
node "<ROOT>/src/cli.js" cloud-readback --data-dir "<DATA>" --task "<task id>" --plan "<plan id>" --digest "<digest>"
```

or, when no programmatic readback exists and the user explicitly confirms the cloud copy is complete:

```text
node "<ROOT>/src/cli.js" cloud-verified --data-dir "<DATA>" --task "<task id>" --plan "<plan id>" --digest "<digest>" --reference "<user-confirmed destination>"
```

A successful upload command or Agent claim is not enough. Quarantining `.git`, `.svn`, or `.hg` anywhere in the plan requires executable readback.

5. Finalize and report the run result:

```text
node "<ROOT>/src/cli.js" finalize --data-dir "<DATA>" --task "<task id>"
```

If verification fails, the CLI restores quarantine. Report the error instead of retrying destructive cleanup. If the error is `VERIFICATION_ROLLBACK_INCOMPLETE`, some paths could not be restored because a conflict exists at their original location: report `details.batchId` and `details.skipped`, do not purge, and tell the user to resolve the conflict and run `restore --batch <batch id>` again. On success, report `quarantineSkipped` separately: those entries changed after planning and remain in place, so never claim that all planned source files were isolated.

## Recovery

```text
node "<ROOT>/src/cli.js" restore --data-dir "<DATA>" --batch "<batch id>"
node "<ROOT>/src/cli.js" purge --data-dir "<DATA>" --batch "<batch id>"
```

`purge` is independently destructive and requires an explicit user request. Never purge merely because a task ended. A batch that is `partially-restored` or `rollback-incomplete` cannot be purged until its conflicts are resolved and `restore` succeeds.

## Completion Report

Report:

- task mode and final artifact or runtime target;
- files kept;
- files quarantined and batch ID;
- files permanently deleted;
- files skipped and the safety reason;
- verification result and any cloud evidence method.

The DSH plugin is a workflow guardrail, not a security sandbox. If it cannot observe a file's creation, treat it as unknown and leave it untouched.
