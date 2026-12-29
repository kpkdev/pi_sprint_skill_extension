# sprint-pipeline for pi

A resumable, gated sprint workflow for the [pi](https://github.com/badlogic/pi-mono) coding agent. It pairs a `/sprint` extension with a companion skill so the agent plans a feature, splits it into dependency-ordered epics and tasks, and can only mark a task complete after its gates pass **and** review signs off. `state.json` is the source of truth, so any run can resume after a crash or restart.

## What it does

- `/sprint init <feature> [artifact-dir]` — create the sprint state and markdown artifacts (default `.pi/sprints/<feature>/`)
- `/sprint approve` — validate the plan / epic split and advance the phase (machine-checked dependency graph, no cycles, no unknown references)
- `/sprint next` — pick a model and start the current phase
- `/sprint gates` / `sprint_run_gates` — run each gate after interactive confirmation (timeout adjustable per gate), save output logs, hand off automatically
- `/sprint detect` + `/sprint apply-gates` — propose build/test/lint gates from project manifests; nothing enters state without confirmation
- `/sprint status`, `/sprint model` — inspect and control
- Two total gate attempts and two review rounds per task; after that the task blocks for user intervention
- Invalid phase/task transitions, dependency cycles, and completion without gates + review sign-off are rejected by the orchestrator

## Install

Requires pi with its bundled `@earendil-works/pi-coding-agent` and `typebox` (both ship with pi, no extra deps).

```sh
./install.sh
# or manually:
cp -r extensions/sprint-pipeline ~/.pi/agent/extensions/
cp -r skills/sprint-pipeline ~/.pi/agent/skills/
```

Restart pi (or start a new session) — `sprint-pipeline` should appear under both Extensions and Skills.

## Usage

```text
/sprint init dark-mode
```

then follow the prompts: write the plan, `/sprint approve`, `/sprint next`, and let the gates and review drive the phases. See `skills/sprint-pipeline/TUTORIAL.md` for a full walkthrough and `skills/sprint-pipeline/SKILL.md` for the workflow contract the agent follows.

## Layout

```text
sprint-pipeline/
├── install.sh
├── extensions/sprint-pipeline/   # /sprint commands + sprint_* tools (TypeScript)
│   ├── index.ts                  # command/tool registration, gate runner, model picker
│   ├── state.ts                  # state types, validation, transitions, atomic writes
│   ├── plan.ts                   # plan markdown validation
│   ├── workflow.ts               # gate outcomes, review findings, gate auto-detection
│   └── workflow.test.ts          # node --experimental-strip-types workflow.test.ts entry
└── skills/sprint-pipeline/        # SKILL.md + tutorial + templates + state schema
```

## Tests

```sh
cd extensions/sprint-pipeline
node --experimental-strip-types -e 'import("./workflow.test.ts").then(m => m.default())'
```

(needs pi's `node_modules` resolvable, e.g. `ln -s ~/.pi/agent/install/releases/<version>/node_modules node_modules`)
