import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

export interface GotchaEntry {
	scope: "global" | "project";
	stack: string;
	platform: string;
	text: string;
}

const STACK_MANIFESTS: ReadonlyArray<readonly [string, string]> = [
	["package.json", "node"],
	["pyproject.toml", "python"],
	["pytest.ini", "python"],
	["requirements.txt", "python"],
	["Cargo.toml", "rust"],
	["go.mod", "go"],
	["pom.xml", "maven"],
	["gradlew", "gradle"],
	["Dockerfile", "docker"],
];

export function detectStacks(cwd: string): string[] {
	const stacks: string[] = [];
	for (const [manifest, stack] of STACK_MANIFESTS) {
		if (existsSync(join(cwd, manifest)) && !stacks.includes(stack)) stacks.push(stack);
	}
	return stacks;
}

export function defaultGotchasDbPath(): string {
	return process.env.GOTCHAS_DB?.trim() || join(homedir(), ".pi", "agent", "gotchas.db");
}

/**
 * Load gotchas relevant to the given project directory from the shared
 * project-gotchas database. Returns an empty list when the database is
 * missing or unreadable — gotchas are advisory and must never break the
 * sprint workflow.
 */
export function loadGotchas(cwd: string, dbPath: string = defaultGotchasDbPath()): GotchaEntry[] {
	try {
		if (!existsSync(dbPath)) return [];
		// Lazy require: gotchas are advisory, so a runtime without node:sqlite
		// must not prevent the sprint extension from loading or running.
		const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const stacks = detectStacks(cwd);
			const stackClause = stacks.length > 0 ? `OR g.stack IN (${stacks.map(() => "?").join(",")})` : "";
			const sql = `
				SELECT g.project_id, g.stack, g.platform, g.text
				FROM gotchas g
				LEFT JOIN projects p ON g.project_id = p.id
				WHERE (g.project_id IS NULL OR p.path = ?)
					AND (g.stack = 'any' ${stackClause})
					AND (g.platform = 'any' OR g.platform = ?)
				ORDER BY g.created_at DESC, g.id DESC
			`;
			const rows = db
				.prepare(sql)
				.all(cwd, ...stacks, process.platform) as Array<{ project_id: number | null; stack: string; platform: string; text: string }>;
			return rows.map((row) => ({
				scope: row.project_id === null ? "global" : "project",
				stack: row.stack,
				platform: row.platform,
				text: row.text,
			}));
		} finally {
			db.close();
		}
	} catch {
		return [];
	}
}

export function formatGotchas(gotchas: readonly GotchaEntry[]): string {
	if (gotchas.length === 0) return "";
	return `\n\nProject gotchas to respect:\n${gotchas.map((g) => `- [${g.scope}] [${g.stack}/${g.platform}] ${g.text}`).join("\n")}`;
}
