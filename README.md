# ohan-rehearse

**Rehearse your database migrations on a copy before they touch production.**

[![CI](https://github.com/Nyakito/ohan-rehearse/actions/workflows/ci.yml/badge.svg)](https://github.com/Nyakito/ohan-rehearse/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/ohan-rehearse)](https://www.npmjs.com/package/ohan-rehearse)
[![license](https://img.shields.io/npm/l/ohan-rehearse)](LICENSE)

A migration that ran in a second on your laptop's empty database can lock a production table with a million rows for minutes, or fail half-way on a row nobody knew existed. `ohan-rehearse` runs your pending migrations on a **copy** of the real database (a Neon or Supabase branch, a restored backup, a container loaded from a dump), measures what they would do, and **rolls everything back**:

```
$ npx ohan-rehearse run
ohan-rehearse · postgres on 127.0.0.1 · Postgres 17.12
20261220_phone FAILED. It would fail in production too. Nothing was changed (rolled back).

✔ 20261201_student_email_index  204 ms
    ⏸ blocks writes on "Student" for 203 ms (ShareLock, from line 1)
    ⚠ line 1: Building this index blocks every write to the table (inserts, updates, deletes) until it finishes. … Use CREATE INDEX CONCURRENTLY, in a migration file of its own. [index-blocks-writes]
✔ 20261210_invoice_fk  379 ms
    ⏸ blocks reads and writes on "Student" for 329 ms (AccessExclusiveLock, from line 2)
    ⏸ blocks writes on "Invoice" for 378 ms (ShareRowExclusiveLock, from line 1)
    ↻ rewrote every row of "Student"
    ⚠ line 1: Adding a foreign key or check constraint checks every existing row while holding a lock that blocks writes. … [constraint-validates-all-rows]
    ⚠ line 2: Changing a column's type usually rewrites the whole table and blocks reads and writes while it does. … [change-column-type]
✖ 20261220_phone  1 ms
    line 1: column "phone" of relation "Student" contains null values
    ALTER TABLE "Student" ADD COLUMN "phone" TEXT NOT NULL
    ✖ line 1: Adding a NOT NULL column without a default fails as soon as the table has any rows. Add a DEFAULT, or add the column as nullable, fill it in, then SET NOT NULL. [add-column-not-null-without-default]

1 failed · 3 blocking locks · 1 danger · 3 warnings · rolled back in 629 ms total
```

<sub>A real run on a local copy with 200,000 students and 200,000 invoices. On a bigger production table those locks last proportionally longer.</sub>

For each pending migration you get:

- **Pass or fail**, with the failing line, Postgres's error, detail and hint.
- **Time per statement**, on real data.
- **Locks that block your app**: which tables, whether reads or only writes are blocked, and for how long.
- **Table rewrites**: statements that copied every row of a table.
- **Row counts that changed**, which catches a data migration that deletes more than you meant.
- **Schema changes**: tables, columns, indexes, constraints and enums added, removed or changed.
- **Lint findings**: risky SQL with the safer way to write it (also available without a database: `ohan-rehearse lint`).

It works with **Prisma** migration folders (pending migrations are read from `_prisma_migrations`) and **plain `.sql` files** (Supabase, dbmate, Flyway-style folders, hand-written SQL). Postgres 12 and later.

## Quick start

```sh
# 1. Make a copy of production (any of these):
#    Neon:      npx neonctl branches create --name rehearse --parent main
#    Supabase:  create a branch in the dashboard or with the Supabase CLI
#    Anything:  pg_dump "$PROD_URL" -Fc -f prod.dump && pg_restore -d "$COPY_URL" prod.dump

# 2. Rehearse against the copy
REHEARSE_DATABASE_URL="postgresql://…copy…" npx ohan-rehearse run
```

Check only the SQL, with no database:

```sh
npx ohan-rehearse lint              # newest migration
npx ohan-rehearse lint --all        # every migration
```

## Is it safe?

- **Everything runs in one transaction that is always rolled back.** The copy is left exactly as it was.
- **It reads `REHEARSE_DATABASE_URL`, never `DATABASE_URL`**, so it cannot pick up your production connection by accident.
- **It refuses to run if other clients are connected** to the database, because that is a sign it is in use. A rehearsal takes real locks, and on a live database those would block your app. (`--allow-busy` overrides this.)
- **It gives up waiting for a lock after 5 seconds** (`--lock-timeout`) instead of queueing behind other sessions.
- Statements that cannot run inside a transaction (`CREATE INDEX CONCURRENTLY`, `VACUUM`) are listed as not rehearsed, and are not run.

## In CI: a report on every pull request

The report is written to the GitHub Actions job summary automatically. With `--markdown` you can also post it as a pull request comment.

```yaml
# .github/workflows/rehearse.yml
name: Rehearse migrations
on:
  pull_request:
    paths: ["prisma/migrations/**"]
jobs:
  rehearse:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }

      # Make a fresh copy of production. Neon branches are instant copies:
      - name: Create a Neon branch
        id: copy
        env: { NEON_API_KEY: "${{ secrets.NEON_API_KEY }}" }
        run: |
          npx neonctl branches create --project-id ${{ vars.NEON_PROJECT_ID }} --name rehearse-${{ github.run_id }} --parent main
          echo "url=$(npx neonctl connection-string rehearse-${{ github.run_id }} --project-id ${{ vars.NEON_PROJECT_ID }})" >> "$GITHUB_OUTPUT"

      - name: Rehearse
        uses: Nyakito/ohan-rehearse@v0
        with:
          database-url: ${{ steps.copy.outputs.url }}
          migrations: prisma/migrations
          markdown: rehearsal.md

      - name: Comment on the pull request
        if: always() && hashFiles('rehearsal.md') != ''
        env: { GH_TOKEN: "${{ github.token }}" }
        run: gh pr comment ${{ github.event.pull_request.number }} --body-file rehearsal.md --edit-last --create-if-none

      - name: Delete the branch
        if: always()
        env: { NEON_API_KEY: "${{ secrets.NEON_API_KEY }}" }
        run: npx neonctl branches delete rehearse-${{ github.run_id }} --project-id ${{ vars.NEON_PROJECT_ID }}
```

Without the action, the same thing is one step: `npx ohan-rehearse run --markdown rehearsal.md` with `REHEARSE_DATABASE_URL` set.

## Options

| Option | Default | |
| --- | --- | --- |
| `--database-url <url>` | `$REHEARSE_DATABASE_URL` | Connection string of the copy. Prisma's `?schema=` is understood. |
| `--migrations <dir>` | `prisma/migrations`, `migrations`, `db/migrations` or `supabase/migrations` | Folder of migrations. |
| `--format prisma\|sql` | detected | Prisma = folders with `migration.sql`; sql = `.sql` files in name order. |
| `--after <name>` | | Plain SQL: rehearse only the migrations after this one. |
| `--lock-timeout <t>` | `5s` | Give up waiting for a lock after this long. |
| `--statement-timeout <t>` | none | Stop any statement that runs longer, e.g. `10min`. |
| `--row-counts exact\|estimate\|off` | `exact` | Exact counts use estimates for tables over 2 million rows. |
| `--allow-busy` | off | Run even when other clients are connected. |
| `--json <file>` / `--markdown <file>` | | Also write the report as JSON or Markdown. |
| `--strict` | off | Exit 1 on dangers and blocking locks too, not only on failures. |

Exit codes: `0` everything ran, `1` a migration failed (or `--strict` found problems), `2` the rehearsal could not run (bad URL, busy database, no migrations).

## Lint rules

| Rule | Severity | Catches |
| --- | --- | --- |
| `add-column-not-null-without-default` | danger | `ADD COLUMN … NOT NULL` with no default: fails on any table with rows |
| `concurrently-in-transaction` | danger | `CONCURRENTLY` in a file with other statements (Prisma runs a file as one transaction) or with `BEGIN` |
| `drop-column`, `drop-table` | danger | Data loss, and old app servers breaking during the deploy |
| `index-blocks-writes` | warning | `CREATE INDEX` without `CONCURRENTLY` on an existing table |
| `change-column-type` | warning | Type changes that rewrite the table under an exclusive lock |
| `set-not-null` | warning | `SET NOT NULL` scanning the table under an exclusive lock |
| `constraint-validates-all-rows` | warning | Foreign keys and checks added without `NOT VALID` |
| `unique-constraint-builds-index` | warning | `ADD UNIQUE` / `PRIMARY KEY` without `USING INDEX` |
| `add-column-volatile-default` | warning | Defaults like `gen_random_uuid()` that rewrite the table |
| `rename` | warning | Renames that break app servers still running the old code |
| `rewrites-every-row` | warning | `UPDATE` / `DELETE` without `WHERE`, `TRUNCATE` |
| `blocking-maintenance` | warning | `VACUUM FULL`, `CLUSTER`, `REINDEX` without `CONCURRENTLY` |

During a rehearsal, locking warnings about tables created in the same rehearsal are dropped, since nobody is using those tables yet.

## API

```ts
import { rehearse, lintSql, formatText, formatMarkdown } from "ohan-rehearse";

const report = await rehearse({ databaseUrl: process.env.REHEARSE_DATABASE_URL!, migrations: "prisma/migrations" });
report.ok;                       // false if any migration failed
report.migrations[0].locks;      // [{ table, mode, blocks: "reads and writes" | "writes", heldMs, line }]
report.migrations[0].rewrites;   // ['"Student"']
report.rowCounts;                // [{ table, before, after, estimated }]
report.schema;                   // [{ kind, change, name, before?, after? }]
console.log(formatText(report));

lintSql('CREATE INDEX i ON "Student"(name);');  // [{ rule: "index-blocks-writes", severity, table, message, fix, line, statement }]
```

## What a rehearsal cannot tell you

- **Exact production timings.** The copy may run on different hardware and has no other traffic. Use the numbers as an order of magnitude.
- **Locks between migrations.** All pending migrations run in one transaction, so if two migrations lock the same table, the lock is reported on the first.
- **Statements that cannot run in a transaction**, such as `CREATE INDEX CONCURRENTLY`, are not run (see above).
- **Code changes.** It checks the database side only. Whether the old app version still works against the new schema is up to your deploy order (the `drop-column` and `rename` rules help).

## Related

Part of the **Ohan** developer tools:

- [**ohan-import**](https://github.com/Nyakito/ohan-import): CSV and Excel uploads with row-by-row errors people can fix
- **ohan-rehearse**: rehearse database migrations on a copy (this package)
- [**ohan-phonecheck**](https://github.com/Nyakito/ohan-phonecheck): accessibility and page-weight checks on a phone-sized screen and a slow network

## License

[MIT](LICENSE) © Nyakito
