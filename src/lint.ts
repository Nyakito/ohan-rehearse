import { NAME, normalizeName, splitStatements, type Statement } from "./sql.js";

export type Severity = "danger" | "warning";

export interface Finding {
  rule: string;
  severity: Severity;
  /** The table the statement works on, when known (normalised: unquoted names lower-cased). */
  table: string | null;
  /** What happens, in plain words. */
  message: string;
  /** What to do instead. */
  fix: string;
  /** Migration name or file, when known. */
  migration?: string;
  /** 1-based line in the file. */
  line: number;
  statement: string;
}

export interface LintOptions {
  /** Migration name to put on each finding. */
  migration?: string;
  /**
   * The migration runner sends the whole file as one transaction (Prisma does). Then
   * CONCURRENTLY cannot work if the file has other statements. Default true.
   */
  fileIsOneTransaction?: boolean;
}

interface Rule {
  id: string;
  severity: Severity;
  test: (code: string) => RegExpExecArray | null | boolean;
  table?: (code: string) => string | null;
  message: string;
  fix: string;
}

const re = (src: string) => new RegExp(src);
const tableOf = (src: string) => (code: string) => {
  const m = re(src).exec(code);
  return m?.[1] ? normalizeName(m[1]) : null;
};
const ALTER = String.raw`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?${NAME}`;
const NOT_CONSTRAINT = String.raw`(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|FOREIGN\b|CHECK\b|EXCLUDE\b)`;
const VOLATILE = /\b(GEN_RANDOM_UUID|UUID_GENERATE_V[14]|RANDOM|CLOCK_TIMESTAMP|TIMEOFDAY|NEXTVAL)\s*\(/;

const RULES: Rule[] = [
  {
    id: "index-blocks-writes",
    severity: "warning",
    test: (c) => /^CREATE (?:UNIQUE )?INDEX (?!CONCURRENTLY)/.test(c),
    table: tableOf(String.raw`\bON (?:ONLY )?${NAME}`),
    message: "Building this index blocks every write to the table (inserts, updates, deletes) until it finishes. On a big table that is minutes of errors or timeouts.",
    fix: "Use CREATE INDEX CONCURRENTLY, in a migration file of its own (it cannot run inside a transaction).",
  },
  {
    id: "add-column-not-null-without-default",
    severity: "danger",
    test: (c) => re(`${ALTER} ADD (?:COLUMN )?(?:IF NOT EXISTS )?${NOT_CONSTRAINT}${NAME} [^,]*\\bNOT NULL\\b`).test(c) && !/\bDEFAULT\b/.test(c) && !/\bGENERATED\b/.test(c),
    table: tableOf(ALTER),
    message: "Adding a NOT NULL column without a default fails as soon as the table has any rows.",
    fix: "Add a DEFAULT, or add the column as nullable, fill it in, then SET NOT NULL.",
  },
  {
    id: "add-column-volatile-default",
    severity: "warning",
    test: (c) => re(`${ALTER} ADD (?:COLUMN )?${NOT_CONSTRAINT}`).test(c) && /\bDEFAULT\b/.test(c) && VOLATILE.test(c),
    table: tableOf(ALTER),
    message: "A default that changes per row (such as gen_random_uuid() or random()) makes Postgres rewrite the whole table while blocking reads and writes.",
    fix: "Add the column without a default, set the default separately (ALTER COLUMN … SET DEFAULT), then fill existing rows in batches.",
  },
  {
    id: "change-column-type",
    severity: "warning",
    test: (c) => re(`${ALTER} .*\\bALTER (?:COLUMN )?${NAME} (?:SET DATA )?TYPE\\b`).test(c),
    table: tableOf(ALTER),
    message: "Changing a column's type usually rewrites the whole table and blocks reads and writes while it does.",
    fix: "Add a new column, copy the data in batches, switch the app over, then drop the old column.",
  },
  {
    id: "set-not-null",
    severity: "warning",
    test: (c) => re(`${ALTER} .*\\bALTER (?:COLUMN )?${NAME} SET NOT NULL\\b`).test(c),
    table: tableOf(ALTER),
    message: "SET NOT NULL reads every row while blocking reads and writes. It also fails if any row still has an empty value.",
    fix: "On big tables: ADD CONSTRAINT … CHECK (col IS NOT NULL) NOT VALID, then VALIDATE CONSTRAINT, then SET NOT NULL (Postgres 12+ skips the scan).",
  },
  {
    id: "constraint-validates-all-rows",
    severity: "warning",
    test: (c) => re(`${ALTER} .*\\bADD (?:CONSTRAINT ${NAME} )?(?:FOREIGN KEY|CHECK)\\b`).test(c) && !/\bNOT VALID\b/.test(c),
    table: tableOf(ALTER),
    message: "Adding a foreign key or check constraint checks every existing row while holding a lock that blocks writes.",
    fix: "Add it with NOT VALID (instant), then run ALTER TABLE … VALIDATE CONSTRAINT in a later migration (does not block writes).",
  },
  {
    id: "unique-constraint-builds-index",
    severity: "warning",
    test: (c) => re(`${ALTER} .*\\bADD (?:CONSTRAINT ${NAME} )?(?:UNIQUE|PRIMARY KEY)\\b`).test(c) && !/\bUSING INDEX\b/.test(c),
    table: tableOf(ALTER),
    message: "Adding a unique or primary key constraint builds an index while blocking reads and writes.",
    fix: "CREATE UNIQUE INDEX CONCURRENTLY first, then ADD CONSTRAINT … UNIQUE USING INDEX that_index.",
  },
  {
    id: "drop-column",
    severity: "danger",
    test: (c) => re(`${ALTER} .*\\bDROP (?:COLUMN )?(?!CONSTRAINT\\b|DEFAULT\\b|NOT NULL\\b|IDENTITY\\b|EXPRESSION\\b)`).test(c) && !/ ALTER (?:COLUMN )?\S+ DROP /.test(c),
    table: tableOf(ALTER),
    message: "Dropping a column deletes its data for good, and app servers still running the old code will fail on it during the deploy.",
    fix: "Stop the app using the column and deploy that first; take a backup; drop the column in a later release.",
  },
  {
    id: "drop-table",
    severity: "danger",
    test: (c) => /^DROP TABLE\b/.test(c),
    table: tableOf(String.raw`^DROP TABLE (?:IF EXISTS )?${NAME}`),
    message: "Dropping a table deletes all of its rows for good.",
    fix: "Make sure nothing reads it any more and that a backup exists; consider renaming it first and dropping it a release later.",
  },
  {
    id: "rename",
    severity: "warning",
    test: (c) => re(`${ALTER} RENAME\\b`).test(c),
    table: tableOf(ALTER),
    message: "Renaming a table or column breaks app servers still running the old code until they are all replaced.",
    fix: "Add the new name alongside the old one (a new column, or a view for a table), move the app over, then remove the old name.",
  },
  {
    id: "rewrites-every-row",
    severity: "warning",
    test: (c) => /^TRUNCATE\b/.test(c) || (/^(DELETE FROM|UPDATE)\b/.test(c) && !/\bWHERE\b/.test(c)),
    table: tableOf(String.raw`^(?:TRUNCATE (?:TABLE )?(?:ONLY )?|DELETE FROM (?:ONLY )?|UPDATE (?:ONLY )?)${NAME}`),
    message: "This changes or removes every row in the table, and holds row locks on all of them until the migration ends.",
    fix: "Check the row counts in the rehearsal report. For large updates, do them in batches outside the migration.",
  },
  {
    id: "blocking-maintenance",
    severity: "warning",
    test: (c) => /^(VACUUM\b.*\bFULL\b|CLUSTER\b|REINDEX\b(?!.*\bCONCURRENTLY\b))/.test(c),
    table: () => null,
    message: "VACUUM FULL, CLUSTER and REINDEX (without CONCURRENTLY) block reads and writes for as long as they run.",
    fix: "Use REINDEX … CONCURRENTLY, or pg_repack for VACUUM FULL / CLUSTER.",
  },
];

/** Checks the SQL of one migration for statements that are risky on a live database. */
export function lintSql(sql: string, options: LintOptions = {}): Finding[] {
  const statements = splitStatements(sql);
  const findings: Finding[] = [];
  const make = (s: Statement, r: Omit<Finding, "line" | "statement" | "migration">): Finding => ({
    ...r,
    ...(options.migration !== undefined ? { migration: options.migration } : {}),
    line: s.line,
    statement: s.text,
  });

  const oneTransaction = options.fileIsOneTransaction ?? true;
  const real = statements.filter((s) => !/^(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK)\b/.test(s.code));
  const explicitTransaction = statements.some((s) => /^(BEGIN|START TRANSACTION)\b/.test(s.code));

  for (const s of statements) {
    for (const rule of RULES) {
      if (rule.test(s.code)) {
        findings.push(make(s, { rule: rule.id, severity: rule.severity, table: rule.table?.(s.code) ?? null, message: rule.message, fix: rule.fix }));
      }
    }
    if (/\bCONCURRENTLY\b/.test(s.code) && (explicitTransaction || (oneTransaction && real.length > 1))) {
      findings.push(
        make(s, {
          rule: "concurrently-in-transaction",
          severity: "danger",
          table: tableOf(String.raw`\bON (?:ONLY )?${NAME}`)(s.code),
          message: "CONCURRENTLY cannot run inside a transaction, and this file runs as one (it has other statements, or BEGIN). The migration will fail.",
          fix: "Put this statement alone in its own migration file.",
        }),
      );
    }
  }
  return findings;
}

/** Every lint rule's id, severity and advice, for documentation and tooling. */
export function lintRules(): ReadonlyArray<{ id: string; severity: Severity; message: string; fix: string }> {
  return [
    ...RULES.map(({ id, severity, message, fix }) => ({ id, severity, message, fix })),
    {
      id: "concurrently-in-transaction",
      severity: "danger" as const,
      message: "CONCURRENTLY cannot run inside a transaction; a file with other statements (or BEGIN) runs as one.",
      fix: "Put the statement alone in its own migration file.",
    },
  ];
}
