import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { GateDefinition, SprintState, TaskState } from "./state.ts";

export interface GateOutcome {
	allPassed: boolean;
	phase: SprintState["phase"];
	taskStatus: TaskState["status"];
}

export function applyGateOutcome(state: SprintState, task: TaskState, ranAny: boolean): GateOutcome | undefined {
	if (!ranAny) return undefined;
	const attempt = task.attempts.gates + 1;
	task.attempts.gates = attempt;
	const latestRuns = new Map<string, (typeof state.gateRuns)[number]>();
	for (const run of state.gateRuns) {
		if (run.taskId === task.id && run.attempt === attempt) latestRuns.set(run.gateId, run);
	}
	const allPassed = state.gates.every((gate) => latestRuns.get(gate.id)?.exitCode === gate.expectedExitCode);
	task.gateStatus = allPassed ? "passed" : "failed";
	if (allPassed) {
		task.status = "review";
		task.reviewStatus = "pending";
		state.phase = "review";
		state.history.push({ timestamp: new Date().toISOString(), phase: "review", taskId: task.id, note: "All gates passed" });
	} else if (task.attempts.gates >= state.maxAttempts) {
		task.status = "blocked";
		state.phase = "blocked";
		state.history.push({
			timestamp: new Date().toISOString(),
			phase: "blocked",
			taskId: task.id,
			note: `Gate attempt limit (${state.maxAttempts}) reached`,
		});
	} else {
		task.status = "gate-fix";
		state.phase = "gate-fix";
		state.history.push({
			timestamp: new Date().toISOString(),
			phase: "gate-fix",
			taskId: task.id,
			note: `Gate attempt ${task.attempts.gates} failed`,
		});
	}
	return { allPassed, phase: state.phase, taskStatus: task.status };
}

export function applyReviewFindings(state: SprintState, task: TaskState): void {
	task.attempts.reviews += 1;
	state.history.push({
		timestamp: new Date().toISOString(),
		phase: "review",
		taskId: task.id,
		note: `Review findings attempt ${task.attempts.reviews}`,
	});
	if (task.attempts.reviews >= state.maxAttempts) {
		task.status = "blocked";
		task.reviewStatus = "blocked";
		state.phase = "blocked";
	} else {
		state.phase = "execution";
		task.status = "active";
		task.gateStatus = "pending";
	}
}

interface PackageJson {
	scripts?: Record<string, string>;
}

async function packageJsonGates(cwd: string): Promise<GateDefinition[]> {
	const path = join(cwd, "package.json");
	if (!existsSync(path)) return [];
	let packageJson: PackageJson;
	try {
		packageJson = JSON.parse(await readFile(path, "utf8")) as PackageJson;
	} catch {
		return [];
	}
	const scripts = packageJson.scripts ?? {};
	const gates: GateDefinition[] = [];
	if (scripts.build) gates.push({ id: "build", command: "npm run build", scope: "project", expectedExitCode: 0, description: "Auto-detected Node build" });
	if (scripts.test) gates.push({ id: "test", command: "npm test", scope: "project", expectedExitCode: 0, description: "Auto-detected Node tests" });
	if (scripts.lint) gates.push({ id: "lint", command: "npm run lint", scope: "project", expectedExitCode: 0, description: "Auto-detected Node lint" });
	return gates;
}

export async function detectGates(cwd: string): Promise<GateDefinition[]> {
	const gates: GateDefinition[] = [];
	gates.push(...(await packageJsonGates(cwd)));
	if (existsSync(join(cwd, "pyproject.toml")) || existsSync(join(cwd, "pytest.ini")) || existsSync(join(cwd, "requirements.txt"))) {
		gates.push({ id: "pytest", command: "python3 -m pytest", scope: "project", expectedExitCode: 0, description: "Auto-detected Python tests" });
	}
	if (existsSync(join(cwd, "Cargo.toml"))) {
		gates.push({ id: "cargo-check", command: "cargo check", scope: "project", expectedExitCode: 0, description: "Auto-detected Rust check" });
		gates.push({ id: "cargo-test", command: "cargo test", scope: "project", expectedExitCode: 0, description: "Auto-detected Rust tests" });
	}
	if (existsSync(join(cwd, "go.mod"))) {
		gates.push({ id: "go-test", command: "go test ./...", scope: "project", expectedExitCode: 0, description: "Auto-detected Go tests" });
	}
	if (existsSync(join(cwd, "pom.xml"))) {
		gates.push({ id: "maven-test", command: "mvn test", scope: "project", expectedExitCode: 0, description: "Auto-detected Maven tests" });
	}
	if (existsSync(join(cwd, "gradlew"))) {
		gates.push({ id: "gradle-test", command: "./gradlew test", scope: "project", expectedExitCode: 0, description: "Auto-detected Gradle tests" });
	}
	return gates;
}
