# Working on ohan-rehearse

Guidance for coding assistants and contributors.

## Using it in a project

Read [llms.txt](llms.txt) for the whole interface on one page. When adding it to a project:

1. Never point it at production. Make a copy first (Neon/Supabase branch, or `pg_restore` of a dump into a scratch database) and pass that URL as `REHEARSE_DATABASE_URL`.
2. Run `npx ohan-rehearse lint` in CI on every pull request that changes migrations (no database needed), and `npx ohan-rehearse run` where a copy is available.
3. When a finding appears, apply its `fix` text. For example, move `CREATE INDEX CONCURRENTLY` into its own Prisma migration folder.

## Changing the code

- `npm test` starts a real Postgres (embedded-postgres) for the tests; `npm run typecheck`; `npm run build`.
- `src/sql.ts` splits SQL into statements; `src/lint.ts` holds the rules; `src/rehearse.ts` runs a rehearsal; `src/report.ts` formats it; `src/cli.ts` is the command line.
- The rehearsal must always end in ROLLBACK. Do not add a mode that commits.
- Every message must say what happens and what to do, in plain words.
- A new lint rule needs tests for what it flags and for what it must not flag.
