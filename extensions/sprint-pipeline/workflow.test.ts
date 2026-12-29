import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	advanceToNextTask,
	canTransition,
	createInitialState,
	validateGraph,
	validateState,
	type SprintState,
	type TaskState,
} from "./state.ts";
import { applyGateOutcome, applyReviewFindings, detectGates } from "./workflow.ts";
import { validatePlanFile } from "./plan.ts";
import { detectStacks, formatGotchas, loadGotchas } from "./gotchas.ts";
import { formatMemories, loadMemories } from "./memories.ts";
import { filterModels, nextStepHint } from "./models.ts";

function task(id: string, dependsOn: string[] = []): TaskState {
	return {
		id,
		epicId: "epic-1",
		order: 1,
		title: id,
		dependsOn,
		acceptanceCriteria: [],
		status: "active",
		gateStatus: "pending",
		reviewStatus: "pending",
		attempts: { gates: 0, reviews: 0 },
		executionFile: `${id}_execution.md`,
		gateFixFile: `${id}_gate_fixes.md`,
		reviewFindingsFile: `${id}_review_findings.md`,
	};
}

function stateWith(taskState: TaskState): SprintState {
	const state = createInitialState("test", "/tmp", "session");
	state.epics = [{ id: "epic-1", order: 1, title: "Epic", intent: "Test", goals: [], status: "active" }];
	state.tasks = [taskState];
	state.currentEpicId = "epic-1";
	state.currentTaskId = taskState.id;
	state.gates = [{ id: "test", command: "true", scope: "project", expectedExitCode: 0 }];
	state.phase = "execution";
	return state;
}

export default async function runSprintWorkflowTests(): Promise<void> {
	assert.equal(canTransition("plan", "epic-split"), true);
	assert.equal(canTransition("plan", "execution"), false);
	assert.equal(canTransition("review", "execution"), true);
	assert.equal(canTransition("complete", "execution"), false);

	const cyclic = stateWith(task("a", ["b"]));
	cyclic.tasks.push(task("b", ["a"]));
	assert.ok(validateGraph(cyclic).some((error) => error.includes("cycle")));
	const incomplete = stateWith(task("pending-task"));
	incomplete.phase = "complete";
	assert.ok(validateState(incomplete).some((error) => error.includes("every task")));

	const gateState = stateWith(task("gate-task"));
	gateState.gateRuns.push({ taskId: "gate-task", gateId: "test", attempt: 1, exitCode: 1, outputFile: "failed.log", timestamp: new Date().toISOString() });
	const failed = applyGateOutcome(gateState, gateState.tasks[0], true);
	assert.equal(failed?.allPassed, false);
	assert.equal(gateState.phase, "gate-fix");
	gateState.gateRuns.push({ taskId: "gate-task", gateId: "test", attempt: 2, exitCode: 0, outputFile: "passed.log", timestamp: new Date().toISOString() });
	const passed = applyGateOutcome(gateState, gateState.tasks[0], true);
	assert.equal(passed?.allPassed, true);
	assert.equal(gateState.phase, "review");

	const skipped = stateWith(task("skipped"));
	skipped.gates.push({ id: "lint", command: "true", scope: "project", expectedExitCode: 0 });
	skipped.gateRuns.push({ taskId: "skipped", gateId: "test", attempt: 1, exitCode: 0, outputFile: "pass.log", timestamp: new Date().toISOString() });
	assert.equal(applyGateOutcome(skipped, skipped.tasks[0], true)?.allPassed, false);

	const limited = stateWith(task("limited"));
	limited.maxAttempts = 2;
	limited.gateRuns.push({ taskId: "limited", gateId: "test", attempt: 1, exitCode: 1, outputFile: "one.log", timestamp: new Date().toISOString() });
	applyGateOutcome(limited, limited.tasks[0], true);
	limited.gateRuns.push({ taskId: "limited", gateId: "test", attempt: 2, exitCode: 1, outputFile: "two.log", timestamp: new Date().toISOString() });
	applyGateOutcome(limited, limited.tasks[0], true);
	assert.equal(limited.phase, "blocked");

	const review = stateWith(task("review-task"));
	review.phase = "review";
	review.tasks[0].status = "review";
	applyReviewFindings(review, review.tasks[0]);
	assert.equal(review.phase, "execution");
	applyReviewFindings(review, review.tasks[0]);
	assert.equal(review.phase, "blocked");

	const epicState = createInitialState("test", "/tmp", "session");
	epicState.epics = [
		{ id: "epic-1", order: 1, title: "A", intent: "i", goals: ["g"], status: "active" },
		{ id: "epic-2", order: 2, title: "B", intent: "i", goals: ["g"], status: "pending" },
		{ id: "epic-3", order: 3, title: "C", intent: "i", goals: ["g"], status: "pending" },
	];
	const done = task("done");
	done.status = "complete";
	const current = task("current");
	current.status = "complete";
	const later = task("later");
	later.epicId = "epic-2";
	later.dependsOn = ["current"];
	later.status = "pending";
	const future = task("future");
	future.epicId = "epic-3";
	future.dependsOn = ["later"];
	future.status = "pending";
	epicState.tasks = [done, current, later, future];
	epicState.currentEpicId = "epic-1";
	epicState.currentTaskId = "current";
	epicState.phase = "execution";
	advanceToNextTask(epicState);
	assert.equal(epicState.currentTaskId, "later");
	assert.equal(epicState.epics.find((epic) => epic.id === "epic-1")?.status, "complete");
	assert.equal(epicState.epics.find((epic) => epic.id === "epic-2")?.status, "active");
	assert.equal(epicState.epics.find((epic) => epic.id === "epic-3")?.status, "pending");

	const directory = await mkdtemp(join(tmpdir(), "sprint-detect-"));
	try {
		await writeFile(join(directory, "package.json"), JSON.stringify({ scripts: { build: "tsc", test: "node --test", lint: "eslint ." } }));
		const proposals = await detectGates(directory);
		assert.deepEqual(proposals.map((gate) => gate.id), ["build", "test", "lint"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
	const pyDirectory = await mkdtemp(join(tmpdir(), "sprint-py-"));
	try {
		await mkdir(join(pyDirectory, "tests"));
		assert.ok(!(await detectGates(pyDirectory)).some((gate) => gate.id === "pytest"));
		await writeFile(join(pyDirectory, "pyproject.toml"), "[project]\nname = \"x\"\n");
		assert.ok((await detectGates(pyDirectory)).some((gate) => gate.id === "pytest"));
	} finally {
		await rm(pyDirectory, { recursive: true, force: true });
	}
	const planDirectory = await mkdtemp(join(tmpdir(), "sprint-plan-"));
	try {
		const planPath = join(planDirectory, "plan.md");
		const graph = {
			epics: [{ id: "epic-1", order: 1, title: "Epic", intent: "Test", goals: ["Verify"] }],
			tasks: [{ id: "task-1", epicId: "epic-1", order: 1, title: "Task", dependsOn: [], acceptanceCriteria: ["Passes"] }],
			gates: [{ id: "test", command: "true", scope: "project", expectedExitCode: 0 }],
		};
		await writeFile(planPath, `Completed plan\n<!-- sprint-plan-status: completed -->\n\n## Dependency graph\n\`\`\`json\n${JSON.stringify(graph)}\n\`\`\`\n`);
		const valid = await validatePlanFile(planPath);
		assert.equal(valid.complete, true);
		assert.deepEqual(valid.errors, []);
		await writeFile(planPath, `# Draft\n\n## Dependency graph\n\`\`\`json\n${JSON.stringify(graph)}\n\`\`\`\n`);
		const draft = await validatePlanFile(planPath);
		assert.equal(draft.complete, false);
		assert.ok(draft.errors.some((error) => error.includes("Completed plan")));
		await writeFile(planPath, `Completed plan\n<!-- sprint-plan-status: completed -->\n\n## Dependency graph\n\nGuidance text between the heading and the fence must not break validation.\n\n\`\`\`json\n${JSON.stringify(graph)}\n\`\`\`\n`);
		const withParagraph = await validatePlanFile(planPath);
		assert.equal(withParagraph.complete, true);
		assert.deepEqual(withParagraph.errors, []);
	} finally {
		await rm(planDirectory, { recursive: true, force: true });
	}

	const gotchaDir = await mkdtemp(join(tmpdir(), "sprint-gotchas-"));
	try {
		await writeFile(join(gotchaDir, "package.json"), "{}");
		assert.deepEqual(detectStacks(gotchaDir), ["node"]);
		const dbPath = join(gotchaDir, "gotchas.db");
		const db = new DatabaseSync(dbPath);
		db.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY, path TEXT UNIQUE, slug TEXT, last_seen TEXT)");
		db.exec("CREATE TABLE gotchas (id INTEGER PRIMARY KEY, project_id INTEGER, stack TEXT, platform TEXT, text TEXT, norm_hash TEXT, source TEXT, created_at TEXT)");
		db.prepare("INSERT INTO projects (path, slug, last_seen) VALUES (?, 'x', 't')").run(gotchaDir);
		const add = db.prepare("INSERT INTO gotchas (project_id, stack, platform, text, norm_hash, source, created_at) VALUES (?, ?, ?, ?, ?, 'manual', 't')");
		add.run(1, "node", "any", "Project node gotcha", "h1");
		add.run(null, "any", "any", "Global any gotcha", "h2");
		add.run(null, "python", "any", "Global python gotcha", "h3");
		add.run(null, "any", "win32", "Windows-only gotcha", "h4");
		db.close();
		const gotchas = loadGotchas(gotchaDir, dbPath);
		assert.deepEqual(gotchas.map((g) => g.text).sort(), ["Global any gotcha", "Project node gotcha"]);
		assert.equal(formatGotchas([]), "");
		assert.ok(formatGotchas(gotchas).includes("[project] [node/any] Project node gotcha"));
		assert.deepEqual(loadGotchas(gotchaDir, join(gotchaDir, "missing.db")), []);
	} finally {
		await rm(gotchaDir, { recursive: true, force: true });
	}

	const models = [
		{ provider: "llama-swap", id: "qwen4-q6kxl" },
		{ provider: "llama-swap", id: "qwen38" },
		{ provider: "radiance", id: "qwen4" },
	];
	assert.equal(createInitialState("t", "/tmp", "s").defaultTimeoutMs, 30_000);
	assert.equal(filterModels(models, "").length, 3);
	assert.deepEqual(filterModels(models, "qwen").map((m) => m.id), ["qwen4-q6kxl", "qwen38", "qwen4"]);
	assert.deepEqual(filterModels(models, "q6").map((m) => m.id), ["qwen4-q6kxl"]);
	assert.deepEqual(filterModels(models, "radiance").map((m) => m.id), ["qwen4"]);
	assert.equal(filterModels(models, "nope").length, 0);
	const hintState = stateWith(task("task-9"));
	hintState.phase = "execution";
	assert.equal(nextStepHint(hintState), "next: execute task-9 — task-9");
	hintState.phase = "review";
	assert.equal(nextStepHint(hintState), "next: review task-9 — task-9");

	const memoryDir = await mkdtemp(join(tmpdir(), "sprint-memory-"));
	try {
		const dbPath = join(memoryDir, "memory.db");
		const db = new DatabaseSync(dbPath);
		db.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY, path TEXT UNIQUE, slug TEXT, last_seen INTEGER)");
		db.exec("CREATE TABLE memories (id INTEGER PRIMARY KEY, project_id INTEGER, kind TEXT, text TEXT, tags TEXT, norm_hash TEXT, created_at INTEGER, reviewed_at INTEGER NULL)");
		db.prepare("INSERT INTO projects (path, slug, last_seen) VALUES (?, 'm', 0)").run(memoryDir);
		const addMemory = db.prepare("INSERT INTO memories (project_id, kind, text, tags, norm_hash, created_at, reviewed_at) VALUES (?, ?, ?, '[]', ?, ?, NULL)");
		addMemory.run(1, "preference", "Project memory", "h1", 1);
		addMemory.run(null, "fact", "Global memory", "h2", 2);
		addMemory.run(null, "fact", "Old global memory", "h3", 0);
		db.close();
		const memories = loadMemories(memoryDir, dbPath, 2);
		assert.deepEqual(memories.map((m) => m.text), ["Global memory", "Project memory"]);
		assert.equal(memories[0].scope, "global");
		assert.equal(memories[1].scope, "project");
		assert.ok(formatMemories(memories).includes("[global] [fact] Global memory"));
		assert.equal(formatMemories([]), "");
		assert.deepEqual(loadMemories(memoryDir, join(memoryDir, "missing.db")), []);
	} finally {
		await rm(memoryDir, { recursive: true, force: true });
	}

	console.log("sprint workflow tests passed");
}
