import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

export interface MemoryEntry {
	scope: "global" | "project";
	kind: string;
	text: string;
}

export const MEMORY_INJECT_LIMIT = 5;

export function defaultMemoryDbPath(): string {
	return process.env.MEMORY_DB?.trim() || join(homedir(), ".pi", "agent", "memory.db");
}

/**
 * Load memories relevant to the given project directory from the memory
 * extension's database. Returns an empty list when the database is missing
 * or unreadable — memories are advisory and must never break the sprint workflow.
 */
export function loadMemories(cwd: string, dbPath: string = defaultMemoryDbPath(), limit: number = MEMORY_INJECT_LIMIT): MemoryEntry[] {
	try {
		if (!existsSync(dbPath)) return [];
		// Lazy require: a runtime without node:sqlite must not break the sprint extension.
		const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const rows = db
				.prepare(
					`SELECT m.project_id, m.kind, m.text
					FROM memories m
					LEFT JOIN projects p ON m.project_id = p.id
					WHERE (m.project_id IS NULL OR p.path = ?)
					ORDER BY COALESCE(m.reviewed_at, m.created_at) DESC, m.id DESC
					LIMIT ?`,
				)
				.all(cwd, limit) as Array<{ project_id: number | null; kind: string; text: string }>;
			return rows.map((row) => ({
				scope: row.project_id === null ? "global" : "project",
				kind: row.kind,
				text: row.text,
			}));
		} finally {
			db.close();
		}
	} catch {
		return [];
	}
}

export function formatMemories(memories: readonly MemoryEntry[]): string {
	if (memories.length === 0) return "";
	return `\n\nRemembered:\n${memories.map((m) => `- [${m.scope}] [${m.kind}] ${m.text}`).join("\n")}`;
}
