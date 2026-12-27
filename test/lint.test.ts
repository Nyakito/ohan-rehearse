import { describe, expect, it } from "vitest";
import { lintRules, lintSql } from "../src/index.js";

const rules = (sql: string, opts = {}) => lintSql(sql, opts).map((f) => f.rule);

describe("lintSql", () => {
  it("flags blocking index builds but not concurrent ones", () => {
    expect(rules('CREATE INDEX "Student_name_idx" ON "Student"("name");', { fileIsOneTransaction: false })).toEqual(["index-blocks-writes"]);
    expect(lintSql('CREATE UNIQUE INDEX i ON "Student"(a)')[0]!.table).toBe("Student");
    expect(rules("CREATE INDEX CONCURRENTLY i ON t(a)")).toEqual([]);
  });

  it("flags CONCURRENTLY in a file that runs as one transaction", () => {
    expect(rules("CREATE INDEX CONCURRENTLY i ON t(a); ALTER TABLE t ADD COLUMN b int;")).toEqual(["concurrently-in-transaction"]);
    expect(rules("BEGIN; CREATE INDEX CONCURRENTLY i ON t(a); COMMIT;", { fileIsOneTransaction: false })).toEqual(["concurrently-in-transaction"]);
  });

  it("flags NOT NULL columns without a default, and volatile defaults", () => {
    expect(rules('ALTER TABLE "User" ADD COLUMN "phone" TEXT NOT NULL;')).toEqual(["add-column-not-null-without-default"]);
    expect(rules(`ALTER TABLE "User" ADD COLUMN "phone" TEXT NOT NULL DEFAULT '';`)).toEqual([]);
    expect(rules("ALTER TABLE u ADD COLUMN id2 uuid DEFAULT gen_random_uuid()")).toEqual(["add-column-volatile-default"]);
    expect(rules("ALTER TABLE u ADD COLUMN created timestamptz DEFAULT now()")).toEqual([]);
    expect(rules("ALTER TABLE u ADD CONSTRAINT c CHECK (a IS NOT NULL) NOT VALID")).toEqual([]);
  });

  it("flags type changes, SET NOT NULL, validating constraints and unique constraints", () => {
    expect(rules('ALTER TABLE "S" ALTER COLUMN "age" SET DATA TYPE BIGINT')).toEqual(["change-column-type"]);
    expect(rules('ALTER TABLE "S" ALTER COLUMN "age" SET NOT NULL')).toEqual(["set-not-null"]);
    expect(rules('ALTER TABLE "S" ADD CONSTRAINT "S_k_fkey" FOREIGN KEY ("k") REFERENCES "K"("id")')).toEqual(["constraint-validates-all-rows"]);
    expect(rules('ALTER TABLE "S" ADD CONSTRAINT "S_k_fkey" FOREIGN KEY ("k") REFERENCES "K"("id") NOT VALID')).toEqual([]);
    expect(rules("ALTER TABLE s ADD CONSTRAINT u UNIQUE (email)")).toEqual(["unique-constraint-builds-index"]);
    expect(rules("ALTER TABLE s ADD CONSTRAINT u UNIQUE USING INDEX s_email")).toEqual([]);
  });

  it("flags data loss and renames", () => {
    expect(rules('ALTER TABLE "S" DROP COLUMN "old"')).toEqual(["drop-column"]);
    expect(rules('ALTER TABLE "S" DROP CONSTRAINT "x"')).toEqual([]);
    expect(rules('ALTER TABLE "S" ALTER COLUMN "a" DROP DEFAULT')).toEqual([]);
    expect(rules('DROP TABLE "Old"')).toEqual(["drop-table"]);
    expect(rules('ALTER TABLE "S" RENAME COLUMN "a" TO "b"')).toEqual(["rename"]);
  });

  it("flags whole-table data changes and blocking maintenance", () => {
    expect(rules("UPDATE s SET a = 1")).toEqual(["rewrites-every-row"]);
    expect(rules("UPDATE s SET a = 1 WHERE id = 2")).toEqual([]);
    expect(rules("DELETE FROM s")).toEqual(["rewrites-every-row"]);
    expect(rules("TRUNCATE s")).toEqual(["rewrites-every-row"]);
    expect(rules("VACUUM FULL s")).toEqual(["blocking-maintenance"]);
    expect(rules("REINDEX TABLE CONCURRENTLY s", { fileIsOneTransaction: false })).toEqual([]);
  });

  it("does not look inside strings or function bodies", () => {
    expect(rules("INSERT INTO log VALUES ('DROP TABLE x')")).toEqual([]);
    expect(rules("CREATE FUNCTION f() RETURNS void AS $$ DELETE FROM s $$ LANGUAGE sql")).toEqual([]);
  });

  it("documents every rule", () => {
    const ids = lintRules().map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("concurrently-in-transaction");
  });
});
