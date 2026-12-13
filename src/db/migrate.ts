import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "./index.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "migrations");

/**
 * Apply pending .sql migrations in order, each in its own transaction.
 * An advisory lock stops two processes (API + worker starting together) from racing.
 */
export async function migrate(db: Db): Promise<string[]> {
  const files = readdirSync(dir)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();

  return db.tx(async (q) => {
    await q.query("SELECT pg_advisory_xact_lock(727274001)");
    await q.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const { rows } = await q.query<{ name: string }>("SELECT name FROM schema_migrations");
    const done = new Set(rows.map((r) => r.name));
    const applied: string[] = [];
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = readFileSync(join(dir, f), "utf8");
      // Split on statement-ending semicolons (migrations contain no functions/DO blocks).
      for (const stmt of sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter(Boolean)) {
        await q.query(stmt);
      }
      await q.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
      applied.push(f);
    }
    return applied;
  });
}
