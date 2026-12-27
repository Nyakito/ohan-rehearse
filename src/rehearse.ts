import pg from "pg";
import { lintSql, type Finding } from "./lint.js";
import { findMigrations, type Migration, type MigrationFormat } from "./migrations.js";
import { normalizeName, splitStatements } from "./sql.js";

export interface RehearseOptions {
  /** Connection string of a COPY of the database (a Neon or Supabase branch, a restored backup, a local container). */
  databaseUrl: string;
  /** Migrations folder. Default: ./prisma/migrations, ./migrations, ./db/migrations or ./supabase/migrations. */
  migrations?: string;
  /** Default: detected ("prisma" when the folder holds <name>/migration.sql). */
  format?: MigrationFormat;
  /** Plain SQL: rehearse only the migrations after this one (by name). Prisma: pending ones are read from _prisma_migrations. */
  after?: string;
  /** Give up on a statement that waits longer than this for a lock. Default "5s". */
  lockTimeout?: string;
  /** Stop any single statement that runs longer than this, e.g. "10min". Default: no limit. */
  statementTimeout?: string;
  /** Run even when other clients are connected (a sign this may be a live database). Default false. */
  allowBusy?: boolean;
  /** Count rows before and after: "exact" (default; estimates for tables over 2 million rows), "estimate" or "off". */
  rowCounts?: "exact" | "estimate" | "off";
  /** Called as each migration starts and ends. */
  onProgress?: (event: { type: "start" | "end"; migration: string; index: number; total: number; status?: MigrationStatus }) => void;
}

export type MigrationStatus = "ok" | "failed" | "not-run";

export type LockMode = "AccessExclusiveLock" | "ExclusiveLock" | "ShareRowExclusiveLock" | "ShareLock";

export interface LockHeld {
  table: string;
  mode: LockMode;
  /** What other sessions cannot do while it is held. */
  blocks: "reads and writes" | "writes";
  /** How long it was held in the rehearsal: from the statement that took it to the end of the migration. */
  heldMs: number;
  /** Line of the statement that took it. */
  line: number;
}

export interface StatementResult {
  line: number;
  sql: string;
  ms: number;
  /** Why the statement was not run, if it was not. */
  skipped?: string;
}

export interface MigrationError {
  message: string;
  code?: string;
  detail?: string;
  hint?: string;
  line: number;
  statement: string;
}

export interface MigrationResult {
  name: string;
  file: string;
  status: MigrationStatus;
  ms: number;
  statements: StatementResult[];
  locks: LockHeld[];
  /** Tables whose storage was rewritten (or truncated): every row was copied while the table was locked. */
  rewrites: string[];
  findings: Finding[];
  error?: MigrationError;
  notes: string[];
}

export interface RowCountChange {
  table: string;
  before: number;
  after: number;
  estimated: boolean;
}

export interface SchemaChange {
  kind: "table" | "column" | "index" | "constraint" | "enum";
  change: "added" | "removed" | "changed";
  name: string;
  before?: string;
  after?: string;
}

export interface RehearsalReport {
  /** True when every pending migration ran without an error. */
  ok: boolean;
  database: { name: string; host: string; version: string };
  format: MigrationFormat;
  dir: string;
  /** Migrations already applied to the database (skipped). */
  alreadyApplied: number;
  migrations: MigrationResult[];
  rowCounts: RowCountChange[];
  schema: SchemaChange[];
  /** Problems found before running, such as a Prisma migration that failed earlier. */
  notes: string[];
  totalMs: number;
  /** Always true: the rehearsal is rolled back, so the database is left as it was. */
  rolledBack: true;
}

const STRONG: Record<string, LockHeld["blocks"]> = {
  AccessExclusiveLock: "reads and writes",
  ExclusiveLock: "writes",
  ShareRowExclusiveLock: "writes",
  ShareLock: "writes",
};
const SYSTEM_SCHEMAS = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'`;
const SKIP_TABLES = new Set(["_prisma_migrations"]);

function connectionConfig(url: string): { config: pg.ClientConfig; schema?: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("The database URL is not valid. It should look like postgresql://user:password@host:5432/dbname");
  }
  // Prisma puts the schema in the URL; node-postgres does not understand it.
  const schema = u.searchParams.get("schema") ?? undefined;
  u.searchParams.delete("schema");
  for (const p of ["connection_limit", "pool_timeout", "pgbouncer", "connect_timeout", "socket_timeout", "statement_cache_size"]) u.searchParams.delete(p);
  return { config: { connectionString: u.toString(), application_name: "ohan-rehearse" }, ...(schema ? { schema } : {}) };
}

function ident(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

interface TableInfo {
  oid: number;
  name: string;
  keys: string[];
  filenode: string;
  estimate: number;
}

async function tables(c: pg.Client): Promise<TableInfo[]> {
  const r = await c.query<{ oid: number; name: string; nsp: string; relname: string; filenode: string; estimate: number }>(
    `SELECT c.oid::int AS oid, c.oid::regclass::text AS name, n.nspname AS nsp, c.relname, c.relfilenode::text AS filenode, c.reltuples::float8 AS estimate
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'm') AND ${SYSTEM_SCHEMAS}`,
  );
  return r.rows
    .filter((t) => !SKIP_TABLES.has(t.relname))
    .map((t) => ({ oid: t.oid, name: t.name, filenode: t.filenode, estimate: t.estimate, keys: [normalizeName(t.name), t.relname, `${t.nsp}.${t.relname}`] }));
}

async function countRows(c: pg.Client, list: TableInfo[], mode: "exact" | "estimate"): Promise<Map<number, { n: number; estimated: boolean }>> {
  const out = new Map<number, { n: number; estimated: boolean }>();
  for (const t of list) {
    if (mode === "estimate" || t.estimate > 2_000_000) out.set(t.oid, { n: Math.max(0, Math.round(t.estimate)), estimated: true });
    else {
      const r = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${t.name}`);
      out.set(t.oid, { n: Number(r.rows[0]!.n), estimated: false });
    }
  }
  return out;
}

async function strongLocks(c: pg.Client): Promise<Array<{ oid: number; mode: string }>> {
  const r = await c.query<{ oid: number; mode: string }>(
    `SELECT l.relation::int AS oid, l.mode FROM pg_locks l
      WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND l.granted
        AND l.mode IN ('AccessExclusiveLock', 'ExclusiveLock', 'ShareRowExclusiveLock', 'ShareLock')`,
  );
  return r.rows;
}

type Snapshot = Map<string, { kind: SchemaChange["kind"]; def: string }>;

async function schemaSnapshot(c: pg.Client): Promise<Snapshot> {
  const snap: Snapshot = new Map();
  const add = (kind: SchemaChange["kind"], name: string, def: string) => snap.set(`${kind}:${name}`, { kind, def });
  const t = await c.query<{ name: string; kind: string }>(
    `SELECT c.oid::regclass::text AS name, c.relkind::text AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm') AND ${SYSTEM_SCHEMAS} AND c.relname <> '_prisma_migrations'`,
  );
  for (const r of t.rows) add("table", r.name, { r: "table", p: "partitioned table", v: "view", m: "materialized view" }[r.kind] ?? r.kind);
  const cols = await c.query<{ tbl: string; col: string; type: string; notnull: boolean; def: string | null }>(
    `SELECT c.oid::regclass::text AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull,
            pg_get_expr(d.adbin, d.adrelid) AS def
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND ${SYSTEM_SCHEMAS} AND c.relname <> '_prisma_migrations'`,
  );
  for (const r of cols.rows) add("column", `${r.tbl}.${r.col}`, `${r.type}${r.notnull ? " NOT NULL" : ""}${r.def ? ` DEFAULT ${r.def}` : ""}`);
  const idx = await c.query<{ name: string; def: string }>(
    `SELECT c.oid::regclass::text || '.' || ic.relname AS name, pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${SYSTEM_SCHEMAS} AND c.relname <> '_prisma_migrations'`,
  );
  for (const r of idx.rows) add("index", r.name, r.def);
  const con = await c.query<{ name: string; def: string }>(
    `SELECT con.conrelid::regclass::text || '.' || con.conname AS name, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE con.conrelid <> 0 AND con.contype IN ('c', 'f', 'u', 'p', 'x') AND ${SYSTEM_SCHEMAS}
        AND con.conrelid::regclass::text <> '_prisma_migrations'`,
  );
  for (const r of con.rows) add("constraint", r.name, r.def);
  const en = await c.query<{ name: string; vals: string }>(
    `SELECT t.oid::regtype::text AS name, string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) AS vals
       FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE ${SYSTEM_SCHEMAS} GROUP BY t.oid`,
  );
  for (const r of en.rows) add("enum", r.name, r.vals);
  return snap;
}

function diffSchema(before: Snapshot, after: Snapshot): SchemaChange[] {
  const out: SchemaChange[] = [];
  const name = (k: string) => k.slice(k.indexOf(":") + 1);
  for (const [k, a] of after) {
    const b = before.get(k);
    if (!b) out.push({ kind: a.kind, change: "added", name: name(k), after: a.def });
    else if (b.def !== a.def) out.push({ kind: a.kind, change: "changed", name: name(k), before: b.def, after: a.def });
  }
  for (const [k, b] of before) if (!after.has(k)) out.push({ kind: b.kind, change: "removed", name: name(k), before: b.def });
  // Columns, indexes and constraints of an added or removed table are implied by it.
  const tablesTouched = new Set(out.filter((c) => c.kind === "table" && c.change !== "changed").map((c) => c.name));
  const order = { table: 0, column: 1, enum: 2, constraint: 3, index: 4 };
  return out
    .filter((c) => c.kind === "table" || c.kind === "enum" || ![...tablesTouched].some((t) => c.name.startsWith(`${t}.`)))
    .sort((x, y) => order[x.kind] - order[y.kind] || x.name.localeCompare(y.name));
}

async function pendingPrisma(c: pg.Client, all: Migration[], notes: string[]): Promise<{ pending: Migration[]; applied: number }> {
  const exists = await c.query<{ t: string | null }>("SELECT to_regclass('_prisma_migrations')::text AS t");
  if (!exists.rows[0]?.t) {
    notes.push("This database has no _prisma_migrations table, so every migration is treated as pending.");
    return { pending: all, applied: 0 };
  }
  const r = await c.query<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }>(
    "SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations",
  );
  const applied = new Set(r.rows.filter((x) => x.finished_at && !x.rolled_back_at).map((x) => x.migration_name));
  for (const x of r.rows) {
    if (!x.finished_at && !x.rolled_back_at) {
      notes.push(
        `The migration ${x.migration_name} failed on this database earlier and was never resolved. \`prisma migrate deploy\` will refuse to run until you fix it and run \`prisma migrate resolve\`.`,
      );
    }
  }
  const names = new Set(all.map((m) => m.name));
  const unknown = [...applied].filter((n) => !names.has(n));
  if (unknown.length) notes.push(`The database has ${unknown.length} applied migration(s) that are not in the folder: ${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? ", …" : ""}.`);
  return { pending: all.filter((m) => !applied.has(m.name)), applied: applied.size };
}

const ONLY_OUTSIDE_TX = /\bCONCURRENTLY\b|^(VACUUM|CREATE DATABASE|DROP DATABASE|ALTER SYSTEM|CREATE TABLESPACE|DROP TABLESPACE)\b/;
const TX_CONTROL = /^(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/;

/**
 * Runs pending migrations on a database inside one transaction, measures each statement, the
 * locks it takes, tables it rewrites, row counts and schema changes, then ROLLS BACK.
 * Nothing is kept, but locks are real while it runs: point it at a copy, not production.
 */
export async function rehearse(options: RehearseOptions): Promise<RehearsalReport> {
  const started = performance.now();
  const found = findMigrations(options.migrations, options.format);
  const { config, schema } = connectionConfig(options.databaseUrl);
  const client = new pg.Client(config);
  try {
    await client.connect();
  } catch (e) {
    throw new Error(`Could not connect to the database: ${(e as Error).message}`);
  }
  const notes: string[] = [];
  try {
    if (schema) await client.query(`SET search_path TO ${ident(schema)}`);
    const info = await client.query<{ db: string; v: string; host: string | null }>(
      "SELECT current_database() AS db, current_setting('server_version') AS v, inet_server_addr()::text AS host",
    );
    const database = { name: info.rows[0]!.db, version: info.rows[0]!.v, host: new URL(options.databaseUrl).hostname };

    if (!options.allowBusy) {
      const busy = await client.query<{ app: string; n: string }>(
        `SELECT coalesce(nullif(application_name, ''), 'unnamed') AS app, count(*)::text AS n FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          GROUP BY 1 ORDER BY 2 DESC`,
      );
      if (busy.rows.length) {
        const total = busy.rows.reduce((s, r) => s + Number(r.n), 0);
        throw new Error(
          `${total} other connection(s) are open on "${database.name}" (${busy.rows.map((r) => `${r.app} × ${r.n}`).join(", ")}). ` +
            "This looks like a database in use. A rehearsal takes real locks that would block those clients. " +
            "Rehearse on a copy (for example a Neon or Supabase branch, or a restored backup), or pass --allow-busy if you are sure.",
        );
      }
    }

    let pending: Migration[];
    let alreadyApplied = 0;
    if (found.format === "prisma") {
      const p = await pendingPrisma(client, found.migrations, notes);
      pending = p.pending;
      alreadyApplied = p.applied;
    } else if (options.after) {
      const at = found.migrations.findIndex((m) => m.name === options.after || `${m.name}.sql` === options.after);
      if (at < 0) throw new Error(`--after: no migration named "${options.after}" in ${found.dir}.`);
      pending = found.migrations.slice(at + 1);
      alreadyApplied = at + 1;
    } else pending = found.migrations;

    await client.query("BEGIN");
    await client.query(`SET LOCAL lock_timeout = '${(options.lockTimeout ?? "5s").replace(/'/g, "")}'`);
    if (options.statementTimeout) await client.query(`SET LOCAL statement_timeout = '${options.statementTimeout.replace(/'/g, "")}'`);
    if (schema) await client.query(`SET LOCAL search_path TO ${ident(schema)}`);

    const countMode = options.rowCounts ?? "exact";
    const beforeTables = await tables(client);
    const existing = new Set(beforeTables.flatMap((t) => t.keys));
    const byOid = new Map(beforeTables.map((t) => [t.oid, t]));
    const beforeCounts = countMode === "off" ? new Map() : await countRows(client, beforeTables, countMode);
    const beforeSchema = await schemaSnapshot(client);

    const results: MigrationResult[] = [];
    let failed = false;
    for (const [index, m] of pending.entries()) {
      if (failed) {
        results.push({ name: m.name, file: m.file, status: "not-run", ms: 0, statements: [], locks: [], rewrites: [], findings: [], notes: [] });
        continue;
      }
      options.onProgress?.({ type: "start", migration: m.name, index, total: pending.length });
      const findings = lintSql(m.sql, { migration: m.name, fileIsOneTransaction: found.format === "prisma" }).filter(
        // Locking advice does not apply to tables this rehearsal created.
        (f) => f.severity === "danger" || f.table === null || existing.has(f.table) || existing.has(f.table.split(".").pop()!),
      );
      const result: MigrationResult = { name: m.name, file: m.file, status: "ok", ms: 0, statements: [], locks: [], rewrites: [], findings, notes: [] };
      const mStart = performance.now();
      const filenodes = new Map((await tables(client)).map((t) => [t.oid, t.filenode]));
      const heldBefore = new Set((await strongLocks(client)).map((l) => `${l.oid}:${l.mode}`));
      const firstSeen = new Map<string, { oid: number; mode: string; at: number; line: number }>();

      await client.query("SAVEPOINT ohan_rehearse_step");
      for (const s of splitStatements(m.sql)) {
        if (TX_CONTROL.test(s.code)) {
          result.statements.push({ line: s.line, sql: s.text, ms: 0, skipped: "transaction control; the rehearsal runs everything in its own transaction" });
          continue;
        }
        if (ONLY_OUTSIDE_TX.test(s.code)) {
          result.statements.push({ line: s.line, sql: s.text, ms: 0, skipped: "cannot run inside a transaction, so it cannot be rehearsed and rolled back" });
          result.notes.push(`Line ${s.line} was not rehearsed: it cannot run inside a transaction. Its time depends on the table's size.`);
          continue;
        }
        const t0 = performance.now();
        try {
          await client.query(s.text);
        } catch (e) {
          const err = e as pg.DatabaseError;
          const ms = performance.now() - t0;
          result.statements.push({ line: s.line, sql: s.text, ms });
          result.status = "failed";
          result.error = {
            message: err.code === "55P03" ? `Gave up waiting for a lock after ${options.lockTimeout ?? "5s"}: another session is using a table this statement needs. ${err.message}` : err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.detail ? { detail: err.detail } : {}),
            ...(err.hint ? { hint: err.hint } : {}),
            line: s.line,
            statement: s.text,
          };
          break;
        }
        const ms = performance.now() - t0;
        result.statements.push({ line: s.line, sql: s.text, ms });
        for (const l of await strongLocks(client)) {
          const key = `${l.oid}:${l.mode}`;
          if (!heldBefore.has(key) && !firstSeen.has(key) && byOid.has(l.oid)) firstSeen.set(key, { ...l, at: t0, line: s.line });
        }
      }
      const mEnd = performance.now();
      result.ms = mEnd - mStart;

      if (result.status === "failed") {
        await client.query("ROLLBACK TO SAVEPOINT ohan_rehearse_step");
        failed = true;
      } else {
        await client.query("RELEASE SAVEPOINT ohan_rehearse_step");
        // Keep only the strongest lock per table.
        const rank = ["ShareLock", "ShareRowExclusiveLock", "ExclusiveLock", "AccessExclusiveLock"];
        const best = new Map<number, { oid: number; mode: string; at: number; line: number }>();
        for (const l of firstSeen.values()) {
          const cur = best.get(l.oid);
          if (!cur || rank.indexOf(l.mode) > rank.indexOf(cur.mode)) best.set(l.oid, l);
        }
        result.locks = [...best.values()].map((l) => ({
          table: byOid.get(l.oid)!.name,
          mode: l.mode as LockMode,
          blocks: STRONG[l.mode]!,
          heldMs: mEnd - l.at,
          line: l.line,
        }));
        for (const t of await tables(client)) {
          const before = filenodes.get(t.oid);
          if (before !== undefined && before !== t.filenode && byOid.has(t.oid)) result.rewrites.push(t.name);
        }
      }
      results.push(result);
      options.onProgress?.({ type: "end", migration: m.name, index, total: pending.length, status: result.status });
    }

    let rowCounts: RowCountChange[] = [];
    let schemaChanges: SchemaChange[] = [];
    if (!failed) {
      if (countMode !== "off") {
        const afterTables = await tables(client);
        const afterCounts = await countRows(client, afterTables.filter((t) => byOid.has(t.oid)), countMode);
        rowCounts = [...afterCounts]
          .map(([oid, a]) => ({ table: byOid.get(oid)!.name, before: beforeCounts.get(oid)?.n ?? 0, after: a.n, estimated: a.estimated || (beforeCounts.get(oid)?.estimated ?? false) }))
          .filter((r) => r.before !== r.after);
      }
      schemaChanges = diffSchema(beforeSchema, await schemaSnapshot(client));
    }
    await client.query("ROLLBACK");

    return {
      ok: !failed && notes.every((n) => !n.includes("failed on this database")),
      database,
      format: found.format,
      dir: found.dir,
      alreadyApplied,
      migrations: results,
      rowCounts,
      schema: schemaChanges,
      notes,
      totalMs: performance.now() - started,
      rolledBack: true,
    };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end().catch(() => {});
  }
}
