import { describe, expect, it } from "vitest";
import { formatMarkdown, formatText, rehearse } from "../src/index.js";
import { freshDb, migrationsDir } from "./helpers.js";

const SEED = `
CREATE TABLE "Student" (id serial PRIMARY KEY, name text, grade int);
INSERT INTO "Student" (name, grade) SELECT 'S' || g, (g % 12) + 1 FROM generate_series(1, 500) g;
CREATE TABLE note (id serial PRIMARY KEY, body text);
INSERT INTO note (body) VALUES ('a'), ('b');
`;

describe("rehearse", () => {
  it("runs pending Prisma migrations, reports locks, rewrites, row counts and schema, then rolls back", async () => {
    const db = await freshDb(
      SEED +
        `CREATE TABLE _prisma_migrations (id text PRIMARY KEY, checksum text, finished_at timestamptz, migration_name text, logs text, rolled_back_at timestamptz, started_at timestamptz DEFAULT now(), applied_steps_count int DEFAULT 0);
         INSERT INTO _prisma_migrations (id, migration_name, finished_at) VALUES ('1', '20260101_init', now());`,
    );
    const dir = migrationsDir(
      {
        "20260101_init": `CREATE TABLE "Student" (id serial PRIMARY KEY);`,
        "20260201_index": `CREATE INDEX "Student_name_idx" ON "Student"("name");`,
        "20260301_type": `ALTER TABLE "Student" ALTER COLUMN "grade" SET DATA TYPE BIGINT;`,
        "20260401_cleanup": `DELETE FROM note WHERE body = 'b'; CREATE TABLE "Fee" (id serial PRIMARY KEY, amount int NOT NULL); CREATE INDEX fee_amount ON "Fee"(amount);`,
      },
      true,
    );
    const r = await rehearse({ databaseUrl: db.url, migrations: dir });
    expect(r.ok).toBe(true);
    expect(r.format).toBe("prisma");
    expect(r.alreadyApplied).toBe(1);
    expect(r.migrations.map((m) => [m.name, m.status])).toEqual([
      ["20260201_index", "ok"],
      ["20260301_type", "ok"],
      ["20260401_cleanup", "ok"],
    ]);
    const [index, type, cleanup] = r.migrations as [any, any, any];
    expect(index.locks).toEqual([expect.objectContaining({ table: '"Student"', mode: "ShareLock", blocks: "writes", line: 1 })]);
    expect(index.findings.map((f: any) => f.rule)).toEqual(["index-blocks-writes"]);
    expect(type.locks[0]).toMatchObject({ table: '"Student"', mode: "AccessExclusiveLock", blocks: "reads and writes" });
    expect(type.rewrites).toEqual(['"Student"']);
    // The index on the brand-new table is not a problem.
    expect(cleanup.findings).toEqual([]);
    expect(r.rowCounts).toEqual([{ table: "note", before: 2, after: 1, estimated: false }]);
    expect(r.schema).toEqual(
      expect.arrayContaining([
        { kind: "table", change: "added", name: '"Fee"', after: "table" },
        { kind: "column", change: "changed", name: '"Student".grade', before: "integer", after: "bigint" },
        expect.objectContaining({ kind: "index", change: "added", name: '"Student".Student_name_idx' }),
      ]),
    );
    expect(r.schema.some((s) => s.name.startsWith('"Fee".'))).toBe(false);

    // Nothing was kept.
    expect(await db.query("SELECT count(*)::int AS n FROM note")).toEqual([{ n: 2 }]);
    expect(await db.query(`SELECT to_regclass('"Fee"') AS t`)).toEqual([{ t: null }]);
    expect(await db.query(`SELECT data_type FROM information_schema.columns WHERE table_name = 'Student' AND column_name = 'grade'`)).toEqual([{ data_type: "integer" }]);

    const text = formatText(r);
    expect(text).toContain("3 pending migrations ran");
    expect(text).toContain('blocks reads and writes on "Student"');
    expect(formatMarkdown(r)).toContain("| ✅ | `20260201_index` |");
  });

  it("reports the failing statement and stops", async () => {
    const db = await freshDb(SEED);
    const dir = migrationsDir({
      "001_phone": `ALTER TABLE "Student" ADD COLUMN phone text;`,
      "002_required": `UPDATE "Student" SET phone = '0' WHERE id < 10;\nALTER TABLE "Student" ALTER COLUMN phone SET NOT NULL;`,
      "003_more": `ALTER TABLE note ADD COLUMN x int;`,
    });
    const r = await rehearse({ databaseUrl: db.url, migrations: dir });
    expect(r.ok).toBe(false);
    expect(r.format).toBe("sql");
    expect(r.migrations.map((m) => m.status)).toEqual(["ok", "failed", "not-run"]);
    const failed = r.migrations[1]!;
    expect(failed.error).toMatchObject({ line: 2, code: "23502" });
    expect(failed.error!.message).toMatch(/contains null values/);
    expect(r.schema).toEqual([]);
    expect(formatText(r)).toContain("002_required FAILED");
    expect(await db.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE column_name = 'phone'`)).toEqual([{ n: 0 }]);
  });

  it("supports --after for plain SQL and skips statements that cannot run in a transaction", async () => {
    const db = await freshDb(SEED);
    const dir = migrationsDir({
      "001": "CREATE TABLE old (id int);",
      "002": `CREATE INDEX CONCURRENTLY note_body ON note(body);`,
      "003": "BEGIN; ALTER TABLE note ADD COLUMN y int; COMMIT;",
    });
    const r = await rehearse({ databaseUrl: db.url, migrations: dir, after: "001" });
    expect(r.alreadyApplied).toBe(1);
    expect(r.migrations.map((m) => m.name)).toEqual(["002", "003"]);
    expect(r.migrations[0]!.statements[0]!.skipped).toMatch(/cannot run inside a transaction/);
    expect(r.migrations[1]!.statements.filter((s) => s.skipped).length).toBe(2);
    expect(r.migrations[1]!.findings).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("refuses a database other clients are using, unless told to go ahead", async () => {
    const db = await freshDb(SEED);
    const pg = (await import("pg")).default;
    const app = new pg.Client({ connectionString: db.url, application_name: "my-api" });
    await app.connect();
    try {
      const dir = migrationsDir({ "001": "ALTER TABLE note ADD COLUMN z int;" });
      await expect(rehearse({ databaseUrl: db.url, migrations: dir })).rejects.toThrow(/1 other connection\(s\).*my-api × 1/);
      const r = await rehearse({ databaseUrl: db.url, migrations: dir, allowBusy: true });
      expect(r.ok).toBe(true);
    } finally {
      await app.end();
    }
  });

  it("gives up quickly when a table is locked by someone else", async () => {
    const db = await freshDb(SEED);
    const pg = (await import("pg")).default;
    const other = new pg.Client({ connectionString: db.url });
    await other.connect();
    await other.query("BEGIN; LOCK TABLE note IN ACCESS SHARE MODE;");
    try {
      const dir = migrationsDir({ "001": "ALTER TABLE note ADD COLUMN z int;" });
      const r = await rehearse({ databaseUrl: db.url, migrations: dir, allowBusy: true, lockTimeout: "300ms" });
      expect(r.ok).toBe(false);
      expect(r.migrations[0]!.error!.message).toMatch(/Gave up waiting for a lock after 300ms/);
    } finally {
      await other.query("ROLLBACK");
      await other.end();
    }
  });

  it("notes a Prisma migration that failed earlier, and Prisma's ?schema= parameter", async () => {
    const db = await freshDb(
      `CREATE SCHEMA app; CREATE TABLE app.t (id int);
       CREATE TABLE app._prisma_migrations (id text PRIMARY KEY, checksum text, finished_at timestamptz, migration_name text, logs text, rolled_back_at timestamptz, started_at timestamptz DEFAULT now(), applied_steps_count int DEFAULT 0);
       INSERT INTO app._prisma_migrations (id, migration_name) VALUES ('1', '001_broken');`,
    );
    const dir = migrationsDir({ "001_broken": "ALTER TABLE t ADD COLUMN a int;" }, true);
    const r = await rehearse({ databaseUrl: `${db.url}?schema=app`, migrations: dir });
    expect(r.notes.join(" ")).toMatch(/001_broken failed on this database earlier/);
    expect(r.ok).toBe(false);
    expect(r.migrations[0]!.status).toBe("ok");
  });

  it("explains a bad URL or folder", async () => {
    await expect(rehearse({ databaseUrl: "nope", migrations: migrationsDir({ a: "SELECT 1" }) })).rejects.toThrow(/not valid/);
    await expect(rehearse({ databaseUrl: "postgres://x@127.0.0.1:1/db", migrations: "/does/not/exist" })).rejects.toThrow(/No folder/);
  });
});
