import { describe, expect, it } from "vitest";
import { splitStatements } from "../src/index.js";
import { normalizeName } from "../src/sql.js";

describe("splitStatements", () => {
  it("splits on semicolons outside strings, comments and dollar quotes", () => {
    const sql = `-- add things; really
CREATE TABLE "Note" (body text DEFAULT 'a;b', "First name" text);
/* block; /* nested; */ still */ INSERT INTO "Note" VALUES (E'it\\'s;', 'x');
CREATE FUNCTION f() RETURNS int AS $fn$ SELECT 1; $fn$ LANGUAGE sql;
SELECT $$;$$`;
    const s = splitStatements(sql);
    expect(s.map((x) => x.line)).toEqual([2, 3, 4, 5]);
    expect(s[0]!.text).toBe(`CREATE TABLE "Note" (body text DEFAULT 'a;b', "First name" text)`);
    expect(s[0]!.code).toBe(`CREATE TABLE "Note" (BODY TEXT DEFAULT '', "First name" TEXT)`);
    expect(s[1]!.code).toBe(`INSERT INTO "Note" VALUES (E'', '')`);
    expect(s[2]!.code).toContain("$$ $$");
    expect(s[3]!.text).toBe("SELECT $$;$$");
  });

  it("ignores empty statements and comment-only text", () => {
    expect(splitStatements(";;\n-- nothing\n")).toEqual([]);
  });

  it("normalises names like Postgres", () => {
    expect(normalizeName('PUBLIC."Student"')).toBe("public.Student");
    expect(normalizeName("Users")).toBe("users");
  });
});
