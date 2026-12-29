---
name: sprint-pipeline
description: Run a resumable, gated sprint workflow with Plan, Epic Split, Execution, Gate Fix, and Review steps. Use when the user asks to plan, split, execute, gate, or review a feature.
---

# Sprint pipeline

Use the `/sprint` extension commands to initialize and advance the workflow. The extension asks for a model before each `/sprint next` step. Gates run automatically with a 30 s default timeout; on failure it offers an interactive one-by-one rerun with a custom timeout per gate.

## Quick start

```text
/sprint init <feature-name> [artifact-directory]
```

The artifact directory is user-selected. If omitted, it defaults to `.pi/sprints/<feature-name>`. Review the prefilled planning prompt, then submit it. Use:

- `/sprint approve` — explicitly approve the plan or epic split after reviewing the artifacts
- `/sprint next` — select a model and start the current phase
- `/sprint gates` — run the planned gates automatically (30 s default timeout), then hand off to the next phase
- `/sprint detect` — write auto-detected gate proposals for user confirmation
- `/sprint apply-gates` — confirm and add the detected proposals to the state gates
- `/sprint status` — show the current phase and state path
- `/sprint model [provider/model]` — select a model manually

All commands accept an optional state path (for example `/sprint next path/to/state.json`); without one, the active or most recently initialized sprint is used.

The model chooser lists all available models in a single prompt and filters them as you type. When a step finishes (approve, `advance=true`, or gates), the chooser for the next step appears automatically with a one-line description of that step in its title; `/sprint next` still works manually.

## Source of truth

`state.json` is authoritative for resume and orchestration. Markdown files are the human-readable plan and history; do not treat them as a substitute for state. Always call `sprint_get_state` before updating state.

The state includes the Pi session ID, current phase, current epic/task, ordered epics, task dependency graph, acceptance criteria, gate definitions/results, review status, and attempt counts.

## Workflow

1. **Plan:** ask clarifying questions and explore without changing source files. Write `<feature>_plan.md` with scope, approach, dependency graph, and gates. The dependency graph must be a JSON code block under `## Dependency graph` containing `epics`, `tasks`, and `gates` arrays. When complete, put `Completed plan` as the first non-empty line and `<!-- sprint-plan-status: completed -->` immediately after it. Auto-detect likely build/test commands with `sprint_detect_gates`, then confirm them with the user. Expected exit code is `0`; gates auto-run with a default timeout of 30000 ms, and on failure you can rerun them one by one with a custom timeout per gate. Task-scoped or project-wide scope must be explicit. Document pre-existing failures as out of scope only when they were covered during planning. Run `/sprint approve` only after the plan is complete and validated.
2. **Epic split:** write `<feature>_epics.md` and update state with ordered epics, tasks, dependencies, acceptance criteria, and gates. Epics execute in order; a task cannot start until its dependencies are complete.
3. **Execution:** implement only the current task. Write `<task>_execution.md` and update state. A task is complete only when its acceptance criteria pass, all gates pass, and review signs off.
4. **Gate fix:** if a gate fails, write `<task>_gate_fixes.md` with the errors, diagnosis, and fix plan. Preserve approved scope and acceptance criteria. Return to execution and call `sprint_run_gates` to re-run the gates. The maximum is two total gate attempts; after the second failed attempt, stop as blocked and ask the user.
5. **Review:** write `<task>_review_findings.md` with severity, location, proposed fix, and resolution. Findings return the task to execution; the review attempt limit is two, and after the second findings round the task is blocked — stop and ask the user. A clean review signs off; mark the task complete with `advance=true` and continue to the next ready task.

Phase instructions may include recalled project gotchas from the shared gotchas database (`~/.pi/agent/gotchas.db`, populated by the project-gotchas extension) and remembered facts from the memory database (`~/.pi/agent/memory.db`, populated by the memory extension) when those databases are present. Both are optional: the sprint workflow works fully without them. When gotchas are shown, treat them as known pitfalls for this project and stack — follow them unless the user says otherwise. When memories are shown, treat them as facts and preferences to respect.

Do not silently change the approved plan, acceptance criteria, dependencies, or gates to make a step pass. If the approach needs to change, stop and ask the user.

## State updates

Use `sprint_detect_gates` for project-manifest proposals; do not add them to state without user confirmation. Use `sprint_update_state` for validated phase/status changes and for the `epics`, `tasks`, and `gates` arrays during epic split. Use `sprint_run_gates` after implementation to run confirmed gate commands and hand off automatically. Use `advance=true` only after review sign-off. The orchestrator rejects invalid phase/task transitions, dependency cycles, unknown references, incomplete dependencies, and completion without gates/review.
