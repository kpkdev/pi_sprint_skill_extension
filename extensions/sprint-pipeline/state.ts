import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

export const PHASES = ["plan", "epic-split", "execution", "gate-fix", "review", "complete", "blocked"] as const;
export const TASK_STATUSES = ["pending", "active", "gate-fix", "review", "complete", "blocked"] as const;
export const GATE_STATUSES = ["pending", "passed", "failed", "skipped"] as const;
export const REVIEW_STATUSES = ["pending", "findings", "signed-off", "blocked"] as const;

export type Phase = (typeof PHASES)[number];
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type GateStatus = (typeof GATE_STATUSES)[number];
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export interface GateDefinition {
	id: string;
	command: string;
	scope: "task" | "project";
	timeoutMs?: number;
	expectedExitCode: number;
	description?: string;
}

export interface EpicState {
	id: string;
	order: number;
	title: string;
	intent: string;
	goals: string[];
	status: "pending" | "active" | "complete";
}

export interface TaskState {
	id: string;
	epicId: string;
	order: number;
	title: string;
	dependsOn: string[];
	acceptanceCriteria: string[];
	status: TaskStatus;
	gateStatus: GateStatus;
	reviewStatus: ReviewStatus;
	attempts: {
		gates: number;
		reviews: number;
	};
	executionFile: string;
	gateFixFile: string;
	reviewFindingsFile: string;
}

export interface GateRun {
	taskId: string;
	gateId: string;
	attempt: number;
	exitCode: number;
	outputFile: string;
	timestamp: string;
}

export interface SprintState {
	schemaVersion: 1;
	feature: string;
	artifactDir: string;
	piSessionId: string;
	phase: Phase;
	currentEpicId: string | null;
	currentTaskId: string | null;
	maxAttempts: number;
	defaultTimeoutMs: number;
	planFile: string;
	epicsFile: string;
	epics: EpicState[];
	tasks: TaskState[];
	gates: GateDefinition[];
	gateRuns: GateRun[];
	history: Array<{ timestamp: string; phase: Phase; taskId?: string; note: string }>;
	createdAt: string;
	updatedAt: string;
}

const PHASE_TRANSITIONS: Record<Phase, readonly Phase[]> = {
	plan: ["plan", "epic-split", "blocked"],
	"epic-split": ["epic-split", "execution", "blocked"],
	execution: ["execution", "gate-fix", "review", "blocked"],
	"gate-fix": ["gate-fix", "execution", "blocked"],
	review: ["review", "execution", "complete", "blocked"],
	complete: ["complete"],
	blocked: ["blocked", "plan", "epic-split", "execution"],
};

const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
	pending: ["pending", "active", "blocked"],
	active: ["active", "gate-fix", "review", "complete", "blocked"],
	"gate-fix": ["gate-fix", "active", "blocked"],
	review: ["review", "active", "complete", "blocked"],
	complete: ["complete"],
	blocked: ["blocked", "active"],
};

export function slugify(value: string): string {
	const slug = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!slug) throw new Error("Feature name must contain at least one letter or number");
	return slug;
}

export function createInitialState(feature: string, artifactDir: string, piSessionId: string): SprintState {
	const now = new Date().toISOString();
	return {
		schemaVersion: 1,
		feature,
		artifactDir,
		piSessionId,
		phase: "plan",
		currentEpicId: null,
		currentTaskId: null,
		maxAttempts: 2,
		defaultTimeoutMs: 300_000,
		planFile: `${feature}_plan.md`,
		epicsFile: `${feature}_epics.md`,
		epics: [],
		tasks: [],
		gates: [],
		gateRuns: [],
		history: [],
		createdAt: now,
		updatedAt: now,
	};
}

export function normalizeEpics(input: Array<Record<string, unknown>>): EpicState[] {
	return input.map((epic, index) => ({
		id: String(epic.id),
		order: Number(epic.order ?? index + 1),
		title: String(epic.title),
		intent: String(epic.intent),
		goals: Array.isArray(epic.goals) ? epic.goals.map(String) : [],
		status: epic.status === "active" || epic.status === "complete" ? epic.status : "pending",
	}));
}

export function normalizeTasks(input: Array<Record<string, unknown>>, previous: TaskState[]): TaskState[] {
	const previousById = new Map(previous.map((task) => [task.id, task]));
	return input.map((task, index) => {
		const id = String(task.id);
		const old = previousById.get(id);
		return {
			id,
			epicId: String(task.epicId),
			order: Number(task.order ?? index + 1),
			title: String(task.title),
			dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn.map(String) : [],
			acceptanceCriteria: Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria.map(String) : [],
			status: isTaskStatus(task.status ?? old?.status) ? (task.status as TaskStatus) : old?.status ?? "pending",
			gateStatus: isGateStatus(task.gateStatus ?? old?.gateStatus) ? (task.gateStatus as GateStatus) : old?.gateStatus ?? "pending",
			reviewStatus: isReviewStatus(task.reviewStatus ?? old?.reviewStatus) ? (task.reviewStatus as ReviewStatus) : old?.reviewStatus ?? "pending",
			attempts: old?.attempts ?? { gates: 0, reviews: 0 },
			executionFile: `${id}_execution.md`,
			gateFixFile: `${id}_gate_fixes.md`,
			reviewFindingsFile: `${id}_review_findings.md`,
		};
	});
}

export function normalizeGates(input: Array<Record<string, unknown>>): GateDefinition[] {
	return input.map((gate) => ({
		id: String(gate.id),
		command: String(gate.command),
		scope: gate.scope === "project" ? "project" : "task",
		timeoutMs: typeof gate.timeoutMs === "number" ? gate.timeoutMs : undefined,
		expectedExitCode: typeof gate.expectedExitCode === "number" ? gate.expectedExitCode : 0,
		description: typeof gate.description === "string" ? gate.description : undefined,
	}));
}

function isTaskStatus(value: unknown): value is TaskStatus {
	return typeof value === "string" && TASK_STATUSES.includes(value as TaskStatus);
}

function isGateStatus(value: unknown): value is GateStatus {
	return typeof value === "string" && GATE_STATUSES.includes(value as GateStatus);
}

function isReviewStatus(value: unknown): value is ReviewStatus {
	return typeof value === "string" && REVIEW_STATUSES.includes(value as ReviewStatus);
}

export async function readState(statePath: string): Promise<SprintState> {
	const parsed = JSON.parse(await readFile(statePath, "utf8")) as SprintState;
	if (
		parsed.schemaVersion !== 1 ||
		!Array.isArray(parsed.epics) ||
		!Array.isArray(parsed.tasks) ||
		!Array.isArray(parsed.gates) ||
		!Array.isArray(parsed.gateRuns) ||
		!Array.isArray(parsed.history)
	) {
		throw new Error(`Unsupported sprint state schema in ${statePath}`);
	}
	return parsed;
}

export async function writeState(statePath: string, state: SprintState): Promise<void> {
	state.updatedAt = new Date().toISOString();
	await mkdir(dirname(statePath), { recursive: true });
	await withFileMutationQueue(statePath, async () => {
		const temporaryPath = `${statePath}.${process.pid}.tmp`;
		await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
		await rename(temporaryPath, statePath);
	});
}

export function taskById(state: SprintState, taskId: string): TaskState | undefined {
	return state.tasks.find((task) => task.id === taskId);
}

export function canTransition(from: Phase, to: Phase): boolean {
	return PHASE_TRANSITIONS[from].includes(to);
}

export function canTaskTransition(from: TaskStatus, to: TaskStatus): boolean {
	return TASK_TRANSITIONS[from].includes(to);
}

export function validateGraph(state: SprintState): string[] {
	const errors: string[] = [];
	const epicIds = new Set<string>();
	const taskIds = new Set<string>();
	const gateIds = new Set<string>();
	for (const epic of state.epics) {
		if (epicIds.has(epic.id)) errors.push(`Duplicate epic ID: ${epic.id}`);
		epicIds.add(epic.id);
	}
	for (const task of state.tasks) {
		if (taskIds.has(task.id)) errors.push(`Duplicate task ID: ${task.id}`);
		taskIds.add(task.id);
		if (!epicIds.has(task.epicId)) errors.push(`Task ${task.id} references unknown epic ${task.epicId}`);
		if (task.dependsOn.includes(task.id)) errors.push(`Task ${task.id} depends on itself`);
	}
	for (const gate of state.gates) {
		if (gateIds.has(gate.id)) errors.push(`Duplicate gate ID: ${gate.id}`);
		gateIds.add(gate.id);
		if (!gate.command.trim()) errors.push(`Gate ${gate.id} has an empty command`);
	}
	for (const task of state.tasks) {
		for (const dependency of task.dependsOn) {
			if (!taskIds.has(dependency)) errors.push(`Task ${task.id} references unknown dependency ${dependency}`);
		}
	}
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const visit = (id: string): boolean => {
		if (visiting.has(id)) return true;
		if (visited.has(id)) return false;
		visiting.add(id);
		const task = state.tasks.find((candidate) => candidate.id === id);
		if (task) {
			for (const dependency of task.dependsOn) {
				if (visit(dependency)) return true;
			}
		}
		visiting.delete(id);
		visited.add(id);
		return false;
	};
	for (const task of state.tasks) {
		if (visit(task.id)) {
			errors.push(`Dependency cycle includes task ${task.id}`);
			break;
		}
	}
	return errors;
}

export function validateState(state: SprintState, previous?: SprintState): string[] {
	const errors = validateGraph(state);
	if (previous) {
		const previousTasks = new Map(previous.tasks.map((task) => [task.id, task]));
		for (const task of state.tasks) {
			const old = previousTasks.get(task.id);
			if (old && !canTaskTransition(old.status, task.status)) {
				errors.push(`Invalid task transition for ${task.id}: ${old.status} -> ${task.status}`);
			}
		}
	}
	if (["execution", "gate-fix", "review"].includes(state.phase) && !state.currentTaskId) {
		errors.push(`Phase ${state.phase} requires a current task`);
	}
	if (state.phase === "complete" && state.tasks.some((task) => task.status !== "complete")) {
		errors.push("Phase complete requires every task to be complete");
	}
	for (const epic of state.epics) {
		if (!epic.title.trim() || !epic.intent.trim() || epic.goals.length === 0 || epic.goals.some((goal) => !goal.trim())) {
			errors.push(`Epic ${epic.id} requires a title, intent, and non-empty goals`);
		}
	}
	for (const task of state.tasks) {
		if (!task.title.trim() || task.acceptanceCriteria.length === 0 || task.acceptanceCriteria.some((criterion) => !criterion.trim())) {
			errors.push(`Task ${task.id} requires a title and non-empty acceptance criteria`);
		}
	}
	const current = state.currentTaskId ? taskById(state, state.currentTaskId) : undefined;
	if (current && state.phase === "execution" && current.status !== "active") errors.push(`Execution phase requires an active current task`);
	if (current && state.phase === "gate-fix" && current.status !== "gate-fix") errors.push(`Gate-fix phase requires a gate-fix current task`);
	if (current && state.phase === "review" && current.status !== "review") errors.push(`Review phase requires a review current task`);
	return errors;
}

export function advanceToNextTask(state: SprintState): void {
	const completed = new Set(
		state.tasks.filter((task) => task.status === "complete").map((task) => task.id),
	);
	const epicOrder = new Map(state.epics.map((epic) => [epic.id, epic.order]));
	const pending = state.tasks
		.filter((task) => task.status !== "complete" && task.status !== "blocked")
		.sort((a, b) => {
			const epicDifference = (epicOrder.get(a.epicId) ?? 0) - (epicOrder.get(b.epicId) ?? 0);
			return epicDifference || a.order - b.order;
		});
	const next = pending.find((task) => task.dependsOn.every((dependency) => completed.has(dependency)));

	if (next) {
		state.currentEpicId = next.epicId;
		state.currentTaskId = next.id;
		state.phase = "execution";
		next.status = "active";
		next.gateStatus = "pending";
		next.reviewStatus = "pending";
	} else if (pending.length > 0) {
		state.phase = "blocked";
	} else {
		state.phase = "complete";
		state.currentEpicId = null;
		state.currentTaskId = null;
	}

	for (const epic of state.epics) {
		const epicTasks = state.tasks.filter((task) => task.epicId === epic.id);
		epic.status = epicTasks.length > 0 && epicTasks.every((task) => task.status === "complete")
			? "complete"
			: epicTasks.some((task) => task.status !== "pending" && task.status !== "complete") ? "active" : "pending";
	}
}
