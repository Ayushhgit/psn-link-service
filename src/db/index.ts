import { mkdirSync } from "node:fs";
import pg from "pg";

/**
 * Minimal DB interface. Production = node-postgres pool. Dev/tests = PGlite
 * (real Postgres compiled to WASM, in-process). Same SQL runs on both.
 *
 * Conventions so both drivers return identical shapes:
 *  - cast counts / bigints in SQL (`::int`, `::text`)
 *  - pass JSON as text and cast (`$1::jsonb`)
 */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly kind: "pg" | "pglite";
}

// Return timestamptz as Date and int8 as string (we cast explicitly where we need numbers).
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => v);

export async function connect(url: string): Promise<Db> {
  if (url.startsWith("pglite:")) return connectPglite(url.slice("pglite:".length).replace(/^\/\//, ""));

  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  });
  // Don't crash the process on an idle client error (e.g. DB restart); pool replaces it.
  pool.on("error", () => undefined);

  return {
    kind: "pg",
    query: (sql, params) => pool.query(sql, params as unknown[]) as never,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn({ query: (s, p) => client.query(s, p as unknown[]) as never });
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function connectPglite(path: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const inMemory = path === "memory" || path === "";
  if (!inMemory) mkdirSync(path, { recursive: true }); // PGlite doesn't create parent folders
  const db = inMemory ? new PGlite() : new PGlite(path);
  await db.waitReady;

  // PGlite is a single connection: serialize transactions so they don't interleave.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => undefined);
    return p;
  };

  return {
    kind: "pglite",
    query: (sql, params) => serial(() => db.query(sql, params) as never),
    tx: (fn) =>
      serial(() =>
        db.transaction((t) => fn({ query: (s, p) => t.query(s, p) as never })),
      ),
    close: () => db.close(),
  };
}
