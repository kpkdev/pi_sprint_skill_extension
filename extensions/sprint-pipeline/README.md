# Sprint pipeline extension

Provides `/sprint` commands and `sprint_get_state`, `sprint_update_state`, `sprint_run_gates`, and `sprint_detect_gates` tools for a resumable, gated feature workflow.

## Commands

- `/sprint init <feature> [artifact-dir]` — create `state.json` and initial markdown files; defaults to `.pi/sprints/<feature>`.
- `/sprint approve [state-path]` — explicitly approve plan or epic-split artifacts and validate the transition.
- `/sprint next [state-path]` — ask for a model and start the current phase.
- `/sprint gates [state-path]` — run each gate automatically with expected exit code `0` and a 30 s default timeout, save output logs, and hand off to the next phase. On failure, offer a one-by-one rerun with a custom timeout per gate.
- `/sprint detect [state-path]` — write auto-detected gate proposals to `gate_proposals.md` and `gate_proposals.json` without changing state.
- `/sprint apply-gates [state-path]` — confirm and apply entries from `gate_proposals.json` to the state gates.
- `/sprint status [state-path]` — show phase and current task.
- `/sprint model [provider/model]` — select a model manually.

Plans must start with `Completed plan` and contain a JSON dependency graph under `## Dependency graph` with `epics`, `tasks`, and `gates` arrays. Plan approval validates the marker, graph, metadata, and gates.

The default gate timeout is 30000 ms and gates auto-run without prompting; after a failure you can rerun them interactively (per-gate confirmation and custom timeout). The state file records the Pi session ID, current phase, dependency graph, gate runs, review status, and attempt counts. Maximum gate attempts are two total attempts; a second failure blocks the task for user intervention.

The companion skill is `sprint-pipeline`; its markdown templates are in `~/.pi/agent/skills/sprint-pipeline/templates/`. See `~/.pi/agent/skills/sprint-pipeline/TUTORIAL.md` for an end-to-end example.
