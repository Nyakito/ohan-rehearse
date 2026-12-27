/** One SQL statement from a migration file. */
export interface Statement {
  /** The statement as written (without the trailing semicolon). */
  text: string;
  /**
   * The statement with comments removed and the contents of strings and dollar-quoted bodies
   * blanked out, upper-cased with single spaces. Safe to match with regular expressions.
   */
  code: string;
  /** 1-based line where the statement starts. */
  line: number;
}

/**
 * Splits SQL into statements, understanding 'strings' (and E'escapes'), "identifiers",
 * $tag$ dollar quotes $tag$, -- line comments and nested /* block comments *\/.
 */
export function splitStatements(sql: string): Statement[] {
  const out: Statement[] = [];
  let start = 0;
  let line = 1;
  let startLine = 1;
  let code = "";
  let idents: string[] = [];
  let seenCode = false;
  let i = 0;

  const push = (end: number) => {
    const text = sql.slice(start, end).trim();
    const c = code
      .replace(/\s+/g, " ")
      .trim()
      .toUpperCase()
      .replace(/\u0002(\d+)\u0003/g, (_, n: string) => idents[Number(n)]!);
    if (c !== "") out.push({ text, code: c, line: startLine });
    code = "";
    idents = [];
    seenCode = false;
  };

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (!seenCode && /\S/.test(ch) && !(ch === "-" && next === "-") && !(ch === "/" && next === "*")) {
      seenCode = true;
      startLine = line;
      start = i;
    }
    if (ch === "\n") line++;

    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end;
      code += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "\n") line++;
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      code += " ";
      continue;
    }
    if (ch === "'") {
      const escapes = /[eE]$/.test(sql.slice(Math.max(0, i - 1), i)) && !/[\w$]/.test(sql[i - 2] ?? "");
      i++;
      while (i < sql.length) {
        if (sql[i] === "\n") line++;
        if (escapes && sql[i] === "\\") i += 2;
        else if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else i++;
      }
      i++;
      code += "''";
      continue;
    }
    if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      const ident = sql.slice(i, stop);
      line += (ident.match(/\n/g) ?? []).length;
      // Keep quoted identifiers (they name tables) exactly as written: a placeholder survives upper-casing.
      code += `\u0002${idents.length}\u0003`;
      idents.push(ident.replace(/\s/g, " "));
      i = stop;
      continue;
    }
    if (ch === "$") {
      const m = /^\$([A-Za-z_][\w]*)?\$/.exec(sql.slice(i));
      if (m && !/[\w$]/.test(sql[i - 1] ?? "")) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end < 0 ? sql.length : end + tag.length;
        line += (sql.slice(i, stop).match(/\n/g) ?? []).length;
        code += "$$ $$";
        i = stop;
        continue;
      }
    }
    if (ch === ";") {
      push(i);
      i++;
      continue;
    }
    code += ch;
    i++;
  }
  if (seenCode) push(sql.length);
  return out;
}

/** Normalises a table name the way Postgres does: unquoted parts are lower-cased. */
export function normalizeName(name: string): string {
  return name
    .split(/\.(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((p) => (p.startsWith('"') ? p.slice(1, -1) : p.toLowerCase()))
    .join(".");
}

const IDENT = String.raw`(?:"[^"]+"|[A-Z_][\w$]*)`;
/** A possibly schema-qualified name, as a regex source. */
export const NAME = String.raw`(${IDENT}(?:\.${IDENT})?)`;
