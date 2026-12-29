import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	advanceToNextTask,
	canTransition,
	createInitialState,
	normalizeEpics,
	normalizeGates,
	normalizeTasks,
	GATE_STATUSES,
	PHASES,
	readState,
	REVIEW_STATUSES,
	slugify,
	taskById,
	TASK_STATUSES,
	validateGraph,
	validateState,
	writeState,
	type GateDefinition,
	type SprintState,
	type TaskState,
} from "./state.ts";
import { applyGateOutcome, applyReviewFindings, detectGates, type GateOutcome } from "./workflow.ts";
import { validatePlanFile } from "./plan.ts";
import { formatGotchas, loadGotchas } from "./gotchas.ts";
import { formatMemories, loadMemories } from "./memories.ts";
import { filterModels, nextStepHint } from "./models.ts";

const ACTIVE_ENTRY = "sprint-pipeline-active";
const DEFAULT_TIMEOUT_MS = 30_000;
let activeStatePath: string | undefined;

const EpicSchema = Type.Object({
	id: Type.String(),
	order: Type.Integer(),
	title: Type.String(),
	intent: Type.String(),
	goals: Type.Array(Type.String()),
	status: Type.Optional(Type.String()),
});

const TaskSchema = Type.Object({
	id: Type.String(),
	epicId: Type.String(),
	order: Type.Integer(),
	title: Type.String(),
	dependsOn: Type.Array(Type.String()),
	acceptanceCriteria: Type.Array(Type.String()),
	status: Type.Optional(Type.String()),
	gateStatus: Type.Optional(Type.String()),
	reviewStatus: Type.Optional(Type.String()),
});

const GateSchema = Type.Object({
	id: Type.String(),
	command: Type.String(),
	scope: Type.Union([Type.Literal("task"), Type.Literal("project")]),
	timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
	expectedExitCode: Type.Optional(Type.Integer()),
	description: Type.Optional(Type.String()),
});

function isOneOf<T extends string>(values: readonly T[], value: string | undefined): value is T {
	return value !== undefined && values.includes(value as T);
}

function persistedStatePath(ctx: ExtensionContext): string | undefined {
	for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
		if (entry.type === "custom" && entry.customType === ACTIVE_ENTRY) {
			const data = entry.data as { statePath?: unknown } | undefined;
			if (typeof data?.statePath === "string") return data.statePath;
		}
	}
	return undefined;
}

async function findDefaultState(cwd: string): Promise<string | undefined> {
	const root = resolve(cwd, ".pi", "sprints");
	if (!existsSync(root)) return undefined;
	const entries = await readdir(root, { withFileTypes: true });
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isDirectory()) continue;
		const candidate = join(root, entry.name, "state.json");
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

async function resolveStatePath(ctx: ExtensionContext, explicitPath?: string): Promise<string | undefined> {
	if (explicitPath) return resolve(ctx.cwd, explicitPath);
	if (activeStatePath) return activeStatePath;
	const persisted = persistedStatePath(ctx);
	if (persisted) {
		activeStatePath = persisted;
		return persisted;
	}
	return findDefaultState(ctx.cwd);
}

async function loadState(ctx: ExtensionContext, explicitPath?: string): Promise<{ path: string; state: SprintState } | undefined> {
	const statePath = await resolveStatePath(ctx, explicitPath);
	if (!statePath) return undefined;
	try {
		return { path: statePath, state: await readState(statePath) };
	} catch (error) {
		ctx.ui.notify(`Could not read sprint state: ${error instanceof Error ? error.message : String(error)}`, "error");
		return undefined;
	}
}

function phaseInstructions(state: SprintState, statePath: string): string {
	const task = state.currentTaskId ? taskById(state, state.currentTaskId) : undefined;
	const taskContext = task
		? `\nCurrent task: ${task.id} — ${task.title}\nAcceptance criteria:\n${task.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n")}`
		: "";
	const common = `Sprint state file: ${statePath}\nArtifact directory: ${state.artifactDir}\nPhase: ${state.phase}${taskContext}\n\nUse sprint_get_state to read the authoritative state before making changes. Markdown files are for humans; state.json is the resume source of truth.`;

	switch (state.phase) {
		case "plan":
			return `${common}\n\nPlan mode: ask clarifying questions and explore the code. Do not change source files. Write the approved plan to ${state.planFile}. Include scope, implementation approach, explicit dependency graph, and gates. Call sprint_detect_gates for proposals, then ask the user to confirm them. Expected exit code is 0; default timeout is ${state.defaultTimeoutMs} ms. Document pre-existing failures as out of scope only when approved during planning.`;
		case "epic-split":
			return `${common}\n\nSplit the approved plan into ordered epics and tasks. Write ${state.epicsFile}. Each epic needs intent and goals; each task needs implementation detail, dependencies, and acceptance criteria. Call sprint_update_state with the epics, tasks, and gates arrays, then set phase to execution with advance=true.`;
		case "execution":
			return `${common}\n\nExecute only the current task. Read its acceptance criteria and the approved plan. Make the implementation changes, update ${task?.executionFile ?? "the execution markdown"}, then call sprint_run_gates. Do not mark the task complete until acceptance criteria, all gates, and review sign-off are satisfied.`;
		case "gate-fix":
			return `${common}\n\nReview the failed gate output and write ${task?.gateFixFile ?? "the gate-fix markdown"}. Preserve approved scope and acceptance criteria. After implementing the fix, return to execution and call sprint_run_gates again.`;
		case "review":
			return `${common}\n\nReview the implementation against the task acceptance criteria and plan. Write ${task?.reviewFindingsFile ?? "the review markdown"}. If findings exist, call sprint_update_state with reviewStatus=findings; if clean, record sign-off, mark the task complete, and use advance=true.`;
		case "complete":
			return `${common}\n\nAll tasks are complete.`;
		case "blocked":
			return `${common}\n\nThe workflow is blocked. Report the blocker; do not bypass gates or dependencies.`;
	}
}

async function selectModel(pi: ExtensionAPI, ctx: ExtensionContext, phase: string, requested?: string, hint?: string): Promise<boolean> {
	const available = ctx.modelRegistry.getAvailable();
	const title = `Sprint ${phase}: choose a model${hint ? ` — ${hint}` : ""}`;
	if (requested) {
		const exact = available.find((candidate) => `${candidate.provider}/${candidate.id}` === requested);
		const matches = exact ? [exact] : filterModels(available, requested);
		const model = exact ?? (matches.length === 1 ? matches[0] : undefined);
		if (!model) {
			ctx.ui.notify(
				matches.length > 1 ? `Ambiguous model "${requested}": ${matches.map((m) => `${m.provider}/${m.id}`).join(", ")}` : `Model not found: ${requested}`,
				"error",
			);
			return false;
		}
		const success = await pi.setModel(model);
		if (!success) ctx.ui.notify(`No authentication for ${model.provider}/${model.id}`, "error");
		return success;
	}
	if (!ctx.hasUI) return true;
	if (available.length === 0) {
		ctx.ui.notify("No models are available", "error");
		return false;
	}
	// One prompt: pi's select lists all models and filters as the user types; Enter selects.
	const choice = await ctx.ui.select(title, available.map((model) => `${model.provider}/${model.id}`));
	if (!choice) return false;
	const model = available.find((candidate) => `${candidate.provider}/${candidate.id}` === choice);
	if (!model) return false;
	const success = await pi.setModel(model);
	if (!success) ctx.ui.notify(`No authentication for ${choice}`, "error");
	return success;
}

async function startNextPhase(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	explicitPath?: string,
	delivery?: "followUp",
): Promise<boolean> {
	const loaded = await loadState(ctx, explicitPath);
	if (!loaded) return false;
	const { path, state } = loaded;
	if (state.phase === "complete" || state.phase === "blocked") {
		ctx.ui.notify(`Sprint phase is ${state.phase}; no automatic handoff.`, "warning");
		return false;
	}
	if (!(await selectModel(pi, ctx, state.phase, undefined, nextStepHint(state)))) return false;
	const instructions = phaseInstructions(state, path) + formatGotchas(loadGotchas(ctx.cwd)) + formatMemories(loadMemories(ctx.cwd));
	pi.sendUserMessage(instructions, delivery ? { deliverAs: delivery } : undefined);
	return true;
}

interface GateRunResult {
	ranAny: boolean;
	outcome?: GateOutcome;
	error?: string;
}

interface GateBatchOptions {
	/** Interactive batches ask before each gate and let the user set a custom timeout. */
	interactive: boolean;
}

async function runGateBatch(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: SprintState,
	path: string,
	task: TaskState,
	options: GateBatchOptions,
): Promise<GateOutcome | undefined> {
	const attempt = task.attempts.gates + 1;
	let ranAny = false;
	for (const gate of state.gates) {
		let timeoutMs = gate.timeoutMs ?? (options.interactive ? state.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
		if (options.interactive) {
			if (!ctx.hasUI) continue;
			const confirmed = await ctx.ui.confirm(
				"Sprint gate",
				`Run "${gate.command}"?\nScope: ${gate.scope}; expected exit code: ${gate.expectedExitCode}; default timeout: ${timeoutMs} ms.`,
			);
			if (!confirmed) continue;
			const timeoutInput = await ctx.ui.input("Sprint gate timeout", `Timeout in ms (default ${timeoutMs})`);
			if (timeoutInput !== undefined) {
				const parsed = Number.parseInt(timeoutInput.trim(), 10);
				if (Number.isInteger(parsed) && parsed > 0) timeoutMs = parsed;
			}
		}
		ranAny = true;
		const shell = process.platform === "win32" ? "cmd" : "sh";
		const args = process.platform === "win32" ? ["/d", "/s", "/c", gate.command] : ["-c", gate.command];
		let exitCode = 1;
		let stdout = "";
		let stderr = "";
		try {
			const result = await pi.exec(shell, args, { cwd: ctx.cwd, timeout: timeoutMs });
			exitCode = typeof result.code === "number" ? result.code : 1;
			stdout = result.stdout;
			stderr = result.stderr;
		} catch (error) {
			stderr = error instanceof Error ? error.message : String(error);
		}
		const outputName = `gate-${slugify(task.id)}-${slugify(gate.id)}-attempt-${attempt}.log`;
		await writeFile(
			join(state.artifactDir, outputName),
			`$ ${gate.command}\n\nstdout:\n${stdout}\n\nstderr:\n${stderr}\n\nexit code: ${exitCode}\n`,
			"utf8",
		);
		state.gateRuns.push({ taskId: task.id, gateId: gate.id, attempt, exitCode, outputFile: outputName, timestamp: new Date().toISOString() });
	}
	if (!ranAny) return undefined;
	const outcome = applyGateOutcome(state, task, true);
	await writeState(path, state);
	return outcome;
}

async function runGates(pi: ExtensionAPI, ctx: ExtensionContext, explicitPath?: string): Promise<GateRunResult> {
	const loaded = await loadState(ctx, explicitPath);
	if (!loaded) return { ranAny: false, error: "No sprint state found" };
	const { path, state } = loaded;
	const task = state.currentTaskId ? taskById(state, state.currentTaskId) : undefined;
	if (!task) return { ranAny: false, error: "Gates require a current task" };
	if (state.gates.length === 0) return { ranAny: false, error: "No gates are defined" };

	// Gates auto-run with the default timeout; on failure offer a one-by-one rerun with custom timeouts.
	let outcome = await runGateBatch(pi, ctx, state, path, task, { interactive: false });
	if (outcome && !outcome.allPassed && ctx.hasUI) {
		const attempt = task.attempts.gates;
		const failedIds = state.gates
			.filter((gate) => {
				const run = state.gateRuns.find((r) => r.taskId === task.id && r.attempt === attempt && r.gateId === gate.id);
				return !run || run.exitCode !== gate.expectedExitCode;
			})
			.map((gate) => gate.id);
		const retry = await ctx.ui.confirm(
			"Sprint gates",
			`Gate(s) failed with the automatic ${DEFAULT_TIMEOUT_MS / 1000}s timeout: ${failedIds.join(", ")}. Rerun the gates one by one with a custom timeout?`,
		);
		if (retry) {
			outcome = (await runGateBatch(pi, ctx, state, path, task, { interactive: true })) ?? outcome;
		}
	}
	if (!outcome) return { ranAny: false };
	ctx.ui.notify(
		outcome.allPassed ? `Gates passed for ${task.id}; review is next.` : `Gates failed for ${task.id}; phase is ${state.phase}.`,
		outcome.allPassed ? "info" : "warning",
	);
	return { ranAny: true, outcome };
}

function stateError(state: SprintState, message: string) {
	return { content: [{ type: "text" as const, text: message }], details: { state }, isError: true };
}

function errorResult(message: string) {
	return { content: [{ type: "text" as const, text: message }], details: {}, isError: true };
}

export default function sprintPipeline(pi: ExtensionAPI): void {
	pi.registerCommand("sprint", {
		description: "Sprint pipeline: init, approve, status, next, gates, detect, apply-gates, model",
		handler: async (args, ctx) => {
			const [command = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			switch (command) {
				case "init": {
					const feature = rest[0];
					if (!feature) {
						ctx.ui.notify("Usage: /sprint init <feature> [artifact-dir]", "warning");
						return;
					}
					const slug = slugify(feature);
					const artifactDir = rest[1] ? resolve(ctx.cwd, rest[1]) : resolve(ctx.cwd, ".pi", "sprints", slug);
					const statePath = join(artifactDir, "state.json");
					if (existsSync(statePath)) {
						ctx.ui.notify(`Sprint state already exists: ${statePath}`, "warning");
						return;
					}
					const state = createInitialState(slug, artifactDir, ctx.sessionManager.getSessionId() ?? "ephemeral");
					await mkdir(artifactDir, { recursive: true });
					await writeFile(join(artifactDir, state.planFile), `# ${slug}: plan\n\n<!-- sprint-plan-status: draft -->\n\n## Goal\n\n## Scope and constraints\n\n## Implementation approach\n\n## Dependency graph\n\n\`\`\`json\n{\n  "epics": [],\n  "tasks": [],\n  "gates": []\n}\n\`\`\`\n\n## Gates\n\n## Open questions\n`, "utf8");
					await writeFile(join(artifactDir, state.epicsFile), `# ${slug}: epics and tasks\n\n## Ordered epics\n\n## Tasks and acceptance criteria\n\n## Dependency graph\n`, "utf8");
					activeStatePath = statePath;
					await writeState(statePath, state);
					pi.appendEntry(ACTIVE_ENTRY, { statePath });
					ctx.ui.setEditorText("/sprint next");
					ctx.ui.notify(`Initialized ${slug}. Submit /sprint next to choose a model and start planning.`, "info");
					return;
				}
				case "approve": {
					const loaded = await loadState(ctx, rest[0]);
					if (!loaded) {
						ctx.ui.notify("No sprint state found.", "warning");
						return;
					}
					const { path, state: original } = loaded;
					if (original.phase !== "plan" && original.phase !== "epic-split") {
						ctx.ui.notify(`Approval is only available in plan or epic-split phase (current: ${original.phase}).`, "warning");
						return;
					}
					const state = structuredClone(original);
					if (original.phase === "plan") {
						const planPath = join(state.artifactDir, state.planFile);
						if (!existsSync(planPath)) {
							ctx.ui.notify("The plan markdown does not exist yet.", "error");
							return;
						}
						try {
							const validation = await validatePlanFile(planPath);
							if (!validation.complete || validation.errors.length > 0) {
								ctx.ui.notify(`Plan validation failed: ${validation.errors.join("; ")}`, "error");
								return;
							}
							const gatesById = new Map(state.gates.map((gate) => [gate.id, gate]));
							for (const gate of validation.gates) gatesById.set(gate.id, gate);
							state.gates = [...gatesById.values()];
						} catch (error) {
							ctx.ui.notify(`Plan validation failed: ${error instanceof Error ? error.message : String(error)}`, "error");
							return;
						}
						state.phase = "epic-split";
						state.history.push({ timestamp: new Date().toISOString(), phase: state.phase, note: "Plan approved" });
					} else {
						if (state.epics.length === 0 || state.tasks.length === 0) {
							ctx.ui.notify("Epic split requires at least one epic and one task.", "error");
							return;
						}
						const graphErrors = validateGraph(state);
						if (graphErrors.length > 0) {
							ctx.ui.notify(graphErrors.join("; "), "error");
							return;
						}
						state.phase = "execution";
						advanceToNextTask(state);
						state.history.push({ timestamp: new Date().toISOString(), phase: state.phase, note: "Epic split approved" });
					}
					if (!canTransition(original.phase, state.phase)) {
						ctx.ui.notify(`Invalid approval transition: ${original.phase} -> ${state.phase}`, "error");
						return;
					}
					const errors = validateState(state, original);
					if (errors.length > 0) {
						ctx.ui.notify(errors.join("; "), "error");
						return;
					}
					await writeState(path, state);
					ctx.ui.notify(`Approved ${original.phase}; next phase: ${state.phase}. Run /sprint next.`, "info");
					return;
				}
				case "status": {
					const loaded = await loadState(ctx, rest[0]);
					if (!loaded) {
						ctx.ui.notify("No sprint state found.", "warning");
						return;
					}
					const { path, state } = loaded;
					const task = state.currentTaskId ? taskById(state, state.currentTaskId) : undefined;
					ctx.ui.notify(`${state.feature}: ${state.phase}\nTask: ${task?.id ?? "none"}\nEpics: ${state.epics.length}; tasks: ${state.tasks.length}; gates: ${state.gates.length}\nState: ${path}\nPi session: ${state.piSessionId}`, "info");
					return;
				}
				case "model": {
					await selectModel(pi, ctx, "manual", rest.join(" ") || undefined);
					return;
				}
				case "next": {
					if (!ctx.isIdle()) {
						ctx.ui.notify("Wait for the current agent run to finish before starting the next sprint step.", "warning");
						return;
					}
					await startNextPhase(pi, ctx, rest[0]);
					return;
				}
				case "gates": {
					const result = await runGates(pi, ctx, rest[0]);
					if (result.error) {
						ctx.ui.notify(result.error, "error");
						return;
					}
					if (result.ranAny) await startNextPhase(pi, ctx, rest[0]);
					return;
				}
				case "apply-gates": {
					const loaded = await loadState(ctx, rest[0]);
					if (!loaded) {
						ctx.ui.notify("No sprint state found.", "warning");
						return;
					}
					const { path, state } = loaded;
					if (!ctx.hasUI) {
						ctx.ui.notify("Applying gate proposals requires interactive confirmation.", "error");
						return;
					}
					const proposalsPath = join(state.artifactDir, "gate_proposals.json");
					if (!existsSync(proposalsPath)) {
						ctx.ui.notify("No gate proposals found. Run /sprint detect first.", "warning");
						return;
					}
					let proposals: GateDefinition[];
					try {
						const parsed = JSON.parse(await readFile(proposalsPath, "utf8")) as unknown;
						if (!Array.isArray(parsed)) throw new Error("Proposal file must contain an array");
						proposals = normalizeGates(parsed as Array<Record<string, unknown>>);
					} catch (error) {
						ctx.ui.notify(`Could not read gate proposals: ${error instanceof Error ? error.message : String(error)}`, "error");
						return;
					}
					const confirmed: GateDefinition[] = [];
					for (const gate of proposals) {
						const approved = await ctx.ui.confirm("Apply sprint gate", `Add gate ${gate.id}: "${gate.command}"?`);
						if (approved) confirmed.push(gate);
					}
					if (confirmed.length === 0) return;
					const byId = new Map(state.gates.map((gate) => [gate.id, gate]));
					for (const gate of confirmed) byId.set(gate.id, gate);
					state.gates = [...byId.values()];
					const errors = validateGraph(state);
					if (errors.length > 0) {
						ctx.ui.notify(errors.join("; "), "error");
						return;
					}
					state.history.push({ timestamp: new Date().toISOString(), phase: state.phase, note: `Applied ${confirmed.length} gate proposal(s)` });
					await writeState(path, state);
					ctx.ui.notify(`Applied ${confirmed.length} gate proposal(s).`, "info");
					return;
				}
				case "detect": {
					const loaded = await loadState(ctx, rest[0]);
					if (!loaded) {
						ctx.ui.notify("No sprint state found.", "warning");
						return;
					}
					const proposals = await detectGates(ctx.cwd);
					const output = join(loaded.state.artifactDir, "gate_proposals.md");
					const jsonOutput = join(loaded.state.artifactDir, "gate_proposals.json");
					await writeFile(output, `# Gate proposals\n\nAuto-detected proposals only. Confirm commands before adding them to state.json.\n\n${proposals.map((gate) => `- ${gate.id}: \`${gate.command}\` (${gate.scope})`).join("\n") || "No proposals detected."}\n`, "utf8");
					await writeFile(jsonOutput, `${JSON.stringify(proposals, null, 2)}\n`, "utf8");
					ctx.ui.notify(`Gate proposals written to ${output} and ${jsonOutput}`, "info");
					return;
				}
				default:
					ctx.ui.notify("Usage: /sprint init|approve|status|next|gates|detect|apply-gates|model [args]", "warning");
			}
		},
	});

	pi.registerTool({
		name: "sprint_get_state",
		label: "Sprint state",
		description: "Read the authoritative sprint JSON state and current phase",
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const loaded = await loadState(ctx);
			if (!loaded) return errorResult("No sprint state found");
			return { content: [{ type: "text", text: JSON.stringify(loaded.state, null, 2) }], details: { state: loaded.state } };
		},
	});

	pi.registerTool({
		name: "sprint_detect_gates",
		label: "Detect sprint gates",
		description: "Propose build/test/lint gates from project manifests; proposals require user confirmation",
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const gates = await detectGates(ctx.cwd);
			return { content: [{ type: "text", text: JSON.stringify(gates, null, 2) }], details: { gates } };
		},
	});

	pi.registerTool({
		name: "sprint_run_gates",
		label: "Run sprint gates",
		description: "Confirm and run planned gates, update state, and hand off to the next phase",
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const result = await runGates(pi, ctx);
			if (result.error) return errorResult(result.error);
			if (result.ranAny) await startNextPhase(pi, ctx, undefined, "followUp");
			return {
				content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
				details: result,
			};
		},
	});

	pi.registerTool({
		name: "sprint_update_state",
		label: "Update sprint state",
		description: "Validate and update sprint phase, graph, gates, task status, and review status",
		parameters: Type.Object({
			phase: Type.Optional(Type.String()),
			taskId: Type.Optional(Type.String()),
			taskStatus: Type.Optional(Type.String()),
			gateStatus: Type.Optional(Type.String()),
			reviewStatus: Type.Optional(Type.String()),
			note: Type.Optional(Type.String()),
			advance: Type.Optional(Type.Boolean()),
			epics: Type.Optional(Type.Array(EpicSchema)),
			tasks: Type.Optional(Type.Array(TaskSchema)),
			gates: Type.Optional(Type.Array(GateSchema)),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const loaded = await loadState(ctx);
			if (!loaded) return errorResult("No sprint state found");
			const { path, state: original } = loaded;
			if (params.phase !== undefined && !isOneOf(PHASES, params.phase)) return stateError(original, `Invalid phase: ${params.phase}`);
			if (params.taskStatus !== undefined && !isOneOf(TASK_STATUSES, params.taskStatus)) return stateError(original, `Invalid task status: ${params.taskStatus}`);
			if (params.gateStatus !== undefined && !isOneOf(GATE_STATUSES, params.gateStatus)) return stateError(original, `Invalid gate status: ${params.gateStatus}`);
			if (params.reviewStatus !== undefined && !isOneOf(REVIEW_STATUSES, params.reviewStatus)) return stateError(original, `Invalid review status: ${params.reviewStatus}`);

			if (params.reviewStatus === "findings" && original.phase !== "review") {
				return stateError(original, "Review findings are only valid in the review phase");
			}
			if (params.taskStatus === "complete" && original.phase !== "review") {
				return stateError(original, "Task completion is only valid after the review phase");
			}
			if (params.reviewStatus === "findings" && params.phase && params.phase !== "execution" && params.phase !== "blocked") {
				return stateError(original, "Review findings must return to execution or blocked");
			}
			if (params.taskStatus === "complete" && !params.advance && params.phase && params.phase !== "review") {
				return stateError(original, "Task completion without advance must remain in review");
			}

			const state = structuredClone(original);
			if (params.epics) state.epics = normalizeEpics(params.epics);
			if (params.tasks) state.tasks = normalizeTasks(params.tasks, original.tasks);
			if (params.gates) state.gates = normalizeGates(params.gates);
			const graphErrors = validateGraph(state);
			if (graphErrors.length > 0) return stateError(original, graphErrors.join("; "));

			const task = params.taskId ? taskById(state, params.taskId) : undefined;
			if (params.taskId && !task) return stateError(original, `Unknown task: ${params.taskId}`);
			if (task) {
				if (params.taskStatus === "active") {
					const incomplete = task.dependsOn.filter((dependency) => taskById(state, dependency)?.status !== "complete");
					if (incomplete.length > 0) return stateError(original, `Dependencies are not complete: ${incomplete.join(", ")}`);
				}
				state.currentEpicId = task.epicId;
				state.currentTaskId = task.id;
				if (params.taskStatus) task.status = params.taskStatus;
				if (params.gateStatus) task.gateStatus = params.gateStatus;
				if (params.reviewStatus) task.reviewStatus = params.reviewStatus;
				if (params.reviewStatus === "findings") applyReviewFindings(state, task);
				if (params.taskStatus === "complete" && (task.gateStatus !== "passed" || task.reviewStatus !== "signed-off")) {
					return stateError(original, "A task can complete only after gates pass and review signs off");
				}
			}
			if (params.phase) state.phase = params.phase;
			if (params.note) state.history.push({ timestamp: new Date().toISOString(), phase: state.phase, taskId: task?.id, note: params.note });
			if (params.advance) {
				const current = state.currentTaskId ? taskById(state, state.currentTaskId) : undefined;
				if (current && (current.status !== "complete" || current.gateStatus !== "passed" || current.reviewStatus !== "signed-off")) {
					return stateError(original, "advance=true requires a completed task with passed gates and review sign-off");
				}
				advanceToNextTask(state);
			}
			if (!canTransition(original.phase, state.phase)) return stateError(original, `Invalid phase transition: ${original.phase} -> ${state.phase}`);
			const errors = validateState(state, original);
			if (errors.length > 0) return stateError(original, errors.join("; "));
			await writeState(path, state);
			if (params.advance || state.phase !== original.phase) {
				// Auto-finish: present the model chooser for the next step, described in its title.
				await startNextPhase(pi, ctx, undefined, "followUp");
			}
			return { content: [{ type: "text", text: JSON.stringify(state, null, 2) }], details: { state } };
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const statePath = persistedStatePath(ctx);
		activeStatePath = statePath;
		if (!statePath || !existsSync(statePath)) return;
		try {
			const state = await readState(statePath);
			const sessionId = ctx.sessionManager.getSessionId() ?? "ephemeral";
			if (state.piSessionId !== sessionId) {
				state.piSessionId = sessionId;
				await writeState(statePath, state);
			}
		} catch (error) {
			ctx.ui.notify(`Could not refresh sprint session ID: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	});
}
