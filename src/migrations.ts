import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export type MigrationFormat = "prisma" | "sql";

export interface Migration {
  /** Folder name (Prisma) or file name without .sql (plain SQL). */
  name: string;
  /** Absolute path of the .sql file. */
  file: string;
  sql: string;
}

export interface FoundMigrations {
  format: MigrationFormat;
  dir: string;
  migrations: Migration[];
}

const natural = new Intl.Collator("en", { numeric: true }).compare;

/** Looks for migrations in `dir`, or in ./prisma/migrations, ./migrations, ./db/migrations. */
export function findMigrations(dir?: string, format?: MigrationFormat): FoundMigrations {
  const candidates = dir ? [dir] : ["prisma/migrations", "migrations", "db/migrations", "supabase/migrations"];
  const found = candidates.map((d) => resolve(d)).find((d) => existsSync(d) && statSync(d).isDirectory());
  if (!found) {
    throw new Error(
      dir
        ? `No folder at ${resolve(dir)}. Pass the folder that holds your migrations with --migrations.`
        : "No migrations folder found (looked for prisma/migrations, migrations, db/migrations, supabase/migrations). Pass one with --migrations.",
    );
  }
  const entries = readdirSync(found, { withFileTypes: true });
  const prismaDirs = entries.filter((e) => e.isDirectory() && existsSync(join(found, e.name, "migration.sql")));
  const sqlFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".sql") && !e.name.endsWith(".down.sql"));
  const kind: MigrationFormat = format ?? (prismaDirs.length > 0 || existsSync(join(found, "migration_lock.toml")) ? "prisma" : "sql");

  const migrations: Migration[] =
    kind === "prisma"
      ? prismaDirs
          .map((e) => e.name)
          .sort(natural)
          .map((name) => {
            const file = join(found, name, "migration.sql");
            return { name, file, sql: readFileSync(file, "utf8") };
          })
      : sqlFiles
          .map((e) => e.name)
          .sort(natural)
          .map((f) => {
            const file = join(found, f);
            return { name: basename(f, ".sql").replace(/\.up$/, ""), file, sql: readFileSync(file, "utf8") };
          });
  if (!migrations.length) throw new Error(`No migrations in ${found}. Expected ${kind === "prisma" ? "folders with a migration.sql" : ".sql files"}.`);
  return { format: kind, dir: found, migrations };
}
