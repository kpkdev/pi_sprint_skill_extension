import { taskById, type SprintState } from "./state.ts";

export interface ModelLike {
	provider: string;
	id: string;
}

/** Filter models by a typed query against "provider/id" (empty query returns all). */
export function filterModels<T extends ModelLike>(models: readonly T[], query: string): T[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...models];
	return models.filter((model) => `${model.provider}/${model.id}`.toLowerCase().includes(q));
}

/** One-line description of the current/next step, shown in the model chooser. */
export function nextStepHint(state: SprintState): string {
	const task = state.currentTaskId ? taskById(state, state.currentTaskId) : undefined;
	switch (state.phase) {
		case "plan":
			return "next: plan the feature";
		case "epic-split":
			return "next: split the plan into epics and tasks";
		case "execution":
			return task ? `next: execute ${task.id} — ${task.title}` : "next: execute the current task";
		case "gate-fix":
			return task ? `next: fix failing gates for ${task.id}` : "next: fix failing gates";
		case "review":
			return task ? `next: review ${task.id} — ${task.title}` : "next: review the current task";
		case "complete":
			return "sprint complete";
		case "blocked":
			return "blocked — resolve with the user";
	}
}
