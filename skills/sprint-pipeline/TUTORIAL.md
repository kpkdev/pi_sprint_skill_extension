# Sprint pipeline tutorial

This tutorial uses a hypothetical dark-mode feature. Replace the example commands and paths with those for your project.

## 1. Initialize a feature

```text
/sprint init dark-mode
```

This creates `.pi/sprints/dark-mode/` with:

- `state.json` — authoritative resume state
- `dark-mode_plan.md` — human-readable plan
- `dark-mode_epics.md` — human-readable epics and tasks

You can choose another artifact directory:

```text
/sprint init dark-mode /path/to/artifacts
```

Submit `/sprint next` when you are ready. Pi asks which model to use before starting the phase.

## 2. Write a verifiable plan

The plan must contain a JSON code block under `## Dependency graph`. When the plan is complete, put these two lines at the top:

```text
Completed plan
<!-- sprint-plan-status: completed -->
```

Example graph:

```json
{
  "epics": [
    {
      "id": "epic-1",
      "order": 1,
      "title": "Theme tokens",
      "intent": "Define the color system",
      "goals": ["Light and dark tokens are defined"]
    },
    {
      "id": "epic-2",
      "order": 2,
      "title": "Dark mode wiring",
      "intent": "Apply the theme",
      "goals": ["The UI follows the selected theme"]
    }
  ],
  "tasks": [
    {
      "id": "task-1",
      "epicId": "epic-1",
      "order": 1,
      "title": "Add color tokens",
      "dependsOn": [],
      "acceptanceCriteria": ["Light and dark token values exist"]
    },
    {
      "id": "task-2",
      "epicId": "epic-2",
      "order": 1,
      "title": "Wire dark mode",
      "dependsOn": ["task-1"],
      "acceptanceCriteria": ["Dark mode changes the rendered colors"]
    }
  ],
  "gates": [
    {
      "id": "build",
      "command": "npm run build",
      "scope": "project",
      "expectedExitCode": 0,
      "timeoutMs": 30000
    },
    {
      "id": "test",
      "command": "npm test",
      "scope": "project",
      "expectedExitCode": 0
    }
  ]
}
```

Every epic needs a title, intent, and non-empty goals. Every task needs a title, an epic, dependencies, and non-empty acceptance criteria. Dependencies must reference existing tasks and contain no cycles.

You can propose gates from project manifests without changing state:

```text
/sprint detect
/sprint apply-gates
```

`apply-gates` asks for confirmation before adding each proposal.

## 3. Approve the plan and epic split

After reviewing the completed plan:

```text
/sprint approve
```

This validates the marker, graph, metadata, and gates, then moves `plan → epic-split`.

During epic split, write `dark-mode_epics.md` and call `sprint_update_state` with the epics, tasks, and gates. Then approve again:

```text
/sprint approve
```

This moves `epic-split → execution` and selects the first task whose dependencies are complete.

## 4. Execute and gate

```text
/sprint next
```

The agent implements only the current task. After implementation it calls `sprint_run_gates`. Gates run automatically with a 30 s default timeout, save output logs, and update the phase; if a gate fails, you are offered a one-by-one rerun with a custom timeout per gate. The phase then becomes:

- all gates pass → `review`
- a gate fails → `gate-fix`
- two total gate attempts fail → `blocked`

A skipped gate does not inherit an earlier pass.

## 5. Fix and review

For gate failures, write `<task>_gate_fixes.md`, preserve the approved scope and acceptance criteria, return to execution, and run the gates again.

For review, write `<task>_review_findings.md`:

- findings → return to execution
- clean review → mark the task complete with `advance=true`

A task is complete only when its acceptance criteria pass, all gates pass, and review signs off. The review attempt limit is also two.

## 6. Resume or inspect

```text
/sprint status
```

`state.json` records the current phase, current task, dependency graph, gate runs, review status, attempt counts, and Pi session ID. Markdown files preserve the human-readable history. If Pi stops, resume the session and run `/sprint next` when ready.
