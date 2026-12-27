#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { lintSql, type Finding } from "./lint.js";
import { findMigrations, type MigrationFormat } from "./migrations.js";
import { rehearse } from "./rehearse.js";
import { formatFindings, formatMarkdown, formatText, totals } from "./report.js";

const HELP = `ohan-rehearse: rehearse database migrations on a copy before they touch production.

Usage
  ohan-rehearse run   [options]   Run pending migrations on a copy, measure them, roll back
  ohan-rehearse lint  [options]   Check migration SQL for risky statements (no database needed)

Options
  --database-url <url>     Copy of your database. Default: $REHEARSE_DATABASE_URL
  --migrations <dir>       Migrations folder. Default: prisma/migrations, migrations,
                           db/migrations or supabase/migrations
  --format prisma|sql      Default: detected
  --after <name>           Plain SQL only: rehearse migrations after this one
  --lock-timeout <time>    Give up waiting for a lock after this long. Default 5s
  --statement-timeout <t>  Stop a statement that runs longer than this, e.g. 10min
  --row-counts <mode>      exact (default), estimate or off
  --allow-busy             Run even if other clients are connected to the database
  --json <file>            Also write the report as JSON
  --markdown <file>        Also write the report as Markdown (for a pull request comment)
  --strict                 Exit with 1 on dangers and blocking locks too, not only failures
  --all                    lint: check every migration, not only the newest
  -h, --help               Show this help

Exit codes: 0 fine, 1 a migration failed (or --strict found problems), 2 could not run.

Examples
  REHEARSE_DATABASE_URL=postgres://… npx ohan-rehearse run
  npx ohan-rehearse lint --migrations prisma/migrations --all
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "database-url": { type: "string" },
      migrations: { type: "string" },
      format: { type: "string" },
      after: { type: "string" },
      "lock-timeout": { type: "string" },
      "statement-timeout": { type: "string" },
      "row-counts": { type: "string" },
      "allow-busy": { type: "boolean" },
      json: { type: "string" },
      markdown: { type: "string" },
      strict: { type: "boolean" },
      all: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0] ?? (values.help ? "help" : "run");
  if (values.help || command === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  const color = process.stdout.isTTY && !process.env.NO_COLOR;
  const format = values.format as MigrationFormat | undefined;
  if (format && format !== "prisma" && format !== "sql") throw new Error("--format must be prisma or sql.");

  if (command === "lint") {
    const found = findMigrations(values.migrations, format);
    const list = values.all ? found.migrations : found.migrations.slice(-1);
    const findings: Finding[] = list.flatMap((m) => lintSql(m.sql, { migration: m.name, fileIsOneTransaction: found.format === "prisma" }));
    process.stdout.write(`${formatFindings(findings, { color })}\n`);
    if (values.json) writeFileSync(values.json, JSON.stringify(findings, null, 2));
    const dangers = findings.filter((f) => f.severity === "danger").length;
    return dangers || (values.strict && findings.length) ? 1 : 0;
  }

  if (command !== "run") throw new Error(`Unknown command "${command}". Use run or lint (see --help).`);
  const databaseUrl = values["database-url"] ?? process.env.REHEARSE_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "Give the connection string of a COPY of your database with --database-url or REHEARSE_DATABASE_URL. " +
        "DATABASE_URL is deliberately not read, so a rehearsal never runs on production by accident.",
    );
  }
  const rowCounts = values["row-counts"] as "exact" | "estimate" | "off" | undefined;
  if (rowCounts && !["exact", "estimate", "off"].includes(rowCounts)) throw new Error("--row-counts must be exact, estimate or off.");

  const report = await rehearse({
    databaseUrl,
    ...(values.migrations ? { migrations: values.migrations } : {}),
    ...(format ? { format } : {}),
    ...(values.after ? { after: values.after } : {}),
    ...(values["lock-timeout"] ? { lockTimeout: values["lock-timeout"] } : {}),
    ...(values["statement-timeout"] ? { statementTimeout: values["statement-timeout"] } : {}),
    ...(rowCounts ? { rowCounts } : {}),
    allowBusy: values["allow-busy"] ?? false,
    onProgress: (e) => {
      if (e.type === "start" && process.stderr.isTTY) process.stderr.write(`  rehearsing ${e.index + 1}/${e.total} ${e.migration}…\r\u001b[K`);
    },
  });
  process.stdout.write(`${formatText(report, { color })}\n`);
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2));
  const md = formatMarkdown(report);
  if (values.markdown) writeFileSync(values.markdown, md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  const t = totals(report);
  return !report.ok || (values.strict && (t.dangers || t.blockingLocks)) ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`ohan-rehearse: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(2);
  },
);
