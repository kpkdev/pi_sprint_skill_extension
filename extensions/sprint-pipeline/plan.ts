import { readFile } from "node:fs/promises";
import {
	createInitialState,
	normalizeEpics,
	normalizeGates,
	normalizeTasks,
	validateGraph,
	type EpicState,
	type GateDefinition,
	type TaskState,
} from "./state.ts";

export interface PlanValidation {
	complete: boolean;
	errors: string[];
	epics: EpicState[];
	tasks: TaskState[];
	gates: GateDefinition[];
}

export async function validatePlanFile(planPath: string): Promise<PlanValidation> {
	const markdown = await readFile(planPath, "utf8");
	const lines = markdown.split(/\r?\n/);
	const firstContentLine = lines.find((line) => line.trim().length > 0)?.trim() ?? "";
	const complete = firstContentLine === "Completed plan" || firstContentLine === "<!-- sprint-plan-status: completed -->";
	const errors: string[] = [];
	if (!complete) errors.push("Plan must start with 'Completed plan'");

	const graphMatch = markdown.match(/## Dependency graph[^\n]*\n[\s\S]*?```json\s*([\s\S]*?)```/i);
	if (!graphMatch) {
		return { complete, errors: [...errors, "Dependency graph must contain a JSON code block"], epics: [], tasks: [], gates: [] };
	}

	let data: { epics?: unknown; tasks?: unknown; gates?: unknown };
	try {
		data = JSON.parse(graphMatch[1]) as { epics?: unknown; tasks?: unknown; gates?: unknown };
	} catch (error) {
		return { complete, errors: [...errors, `Dependency graph JSON is invalid: ${error instanceof Error ? error.message : String(error)}`], epics: [], tasks: [], gates: [] };
	}
	if (!Array.isArray(data.epics) || !Array.isArray(data.tasks)) {
		return { complete, errors: [...errors, "Dependency graph requires epics and tasks arrays"], epics: [], tasks: [], gates: [] };
	}

	const epics = normalizeEpics(data.epics as Array<Record<string, unknown>>);
	const tasks = normalizeTasks(data.tasks as Array<Record<string, unknown>>, []);
	const gates = normalizeGates(Array.isArray(data.gates) ? (data.gates as Array<Record<string, unknown>>) : []);
	if (epics.length === 0) errors.push("Dependency graph requires at least one epic");
	if (tasks.length === 0) errors.push("Dependency graph requires at least one task");
	if (gates.length === 0) errors.push("Plan requires at least one gate");

	for (const epic of epics) {
		if (!epic.title.trim()) errors.push(`Epic ${epic.id} requires a title`);
		if (!epic.intent.trim()) errors.push(`Epic ${epic.id} requires intent`);
		if (epic.goals.length === 0 || epic.goals.some((goal) => !goal.trim())) errors.push(`Epic ${epic.id} requires non-empty goals`);
	}
	for (const task of tasks) {
		if (!task.title.trim()) errors.push(`Task ${task.id} requires a title`);
		if (task.acceptanceCriteria.length === 0 || task.acceptanceCriteria.some((criterion) => !criterion.trim())) {
			errors.push(`Task ${task.id} requires non-empty acceptance criteria`);
		}
	}

	const state = createInitialState("plan", planPath, "plan");
	state.epics = epics;
	state.tasks = tasks;
	state.gates = gates;
	errors.push(...validateGraph(state));
	return { complete, errors: [...new Set(errors)], epics, tasks, gates };
}
