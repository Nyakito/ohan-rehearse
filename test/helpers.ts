import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { inject } from "vitest";

let n = 0;

/** A fresh database with `seed` run in it; returns its URL and a query helper. */
export async function freshDb(seed = "") {
  const base = inject("pgUrl");
  const name = `t_${process.pid}_${Date.now()}_${n++}`;
  const admin = new pg.Client({ connectionString: `${base}/postgres` });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = `${base}/${name}`;
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  if (seed) await c.query(seed);
  await c.end();
  const query = async (sql: string) => {
    const k = new pg.Client({ connectionString: url });
    await k.connect();
    try {
      return (await k.query(sql)).rows;
    } finally {
      await k.end();
    }
  };
  return { url, query };
}

/** Writes migrations to a temp folder. Prisma layout when `prisma` is true. */
export function migrationsDir(files: Record<string, string>, prisma = false): string {
  const dir = mkdtempSync(join(tmpdir(), "ohan-rehearse-m-"));
  for (const [name, sql] of Object.entries(files)) {
    if (prisma) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "migration.sql"), sql);
    } else writeFileSync(join(dir, `${name}.sql`), sql);
  }
  if (prisma) writeFileSync(join(dir, "migration_lock.toml"), 'provider = "postgresql"\n');
  return dir;
}
