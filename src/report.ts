import type { Finding } from "./lint.js";
import type { MigrationResult, RehearsalReport } from "./rehearse.js";

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} min ${Math.round((ms % 60_000) / 1000)} s`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const short = (sql: string, max = 100) => {
  const s = sql.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const fmt = (n: number, estimated: boolean) => `${estimated ? "~" : ""}${n.toLocaleString("en-US")}`;

export interface Totals {
  migrations: number;
  failed: number;
  dangers: number;
  warnings: number;
  blockingLocks: number;
}

export function totals(r: RehearsalReport): Totals {
  const ran = r.migrations;
  const findings = ran.flatMap((m) => m.findings);
  return {
    migrations: ran.length,
    failed: ran.filter((m) => m.status === "failed").length,
    dangers: findings.filter((f) => f.severity === "danger").length,
    warnings: findings.filter((f) => f.severity === "warning").length,
    blockingLocks: ran.reduce((s, m) => s + m.locks.length, 0),
  };
}

function headline(r: RehearsalReport): string {
  const t = totals(r);
  if (!t.migrations) return `Nothing to rehearse: all ${plural(r.alreadyApplied, "migration")} are already applied.`;
  if (t.failed) {
    const f = r.migrations.find((m) => m.status === "failed")!;
    return `${f.name} FAILED. It would fail in production too. Nothing was changed (rolled back).`;
  }
  return `${plural(t.migrations, "pending migration")} ran in ${duration(r.migrations.reduce((s, m) => s + m.ms, 0))}. Everything was rolled back.`;
}

function migrationLine(m: MigrationResult, icon: (s: MigrationResult["status"]) => string): string {
  return `${icon(m.status)} ${m.name}${m.status === "not-run" ? " (not run: an earlier migration failed)" : `  ${duration(m.ms)}`}`;
}

function findingText(f: Finding): string {
  return `${f.message} ${f.fix}`;
}

/** A report for the terminal. */
export function formatText(r: RehearsalReport, options: { color?: boolean } = {}): string {
  const c = options.color ?? false;
  const paint = (code: string) => (s: string) => (c ? `\u001b[${code}m${s}\u001b[0m` : s);
  const red = paint("31");
  const yellow = paint("33");
  const green = paint("32");
  const dim = paint("2");
  const bold = paint("1");
  const icon = (s: MigrationResult["status"]) => (s === "ok" ? green("✔") : s === "failed" ? red("✖") : dim("·"));
  const out: string[] = [];

  out.push(bold(`ohan-rehearse · ${r.database.name} on ${r.database.host} · Postgres ${r.database.version.split(" ")[0]}`));
  out.push(headline(r));
  for (const n of r.notes) out.push(yellow(`! ${n}`));
  out.push("");

  for (const m of r.migrations) {
    out.push(migrationLine(m, icon));
    if (m.error) {
      out.push(red(`    line ${m.error.line}: ${m.error.message}`));
      if (m.error.detail) out.push(red(`    ${m.error.detail}`));
      if (m.error.hint) out.push(`    hint: ${m.error.hint}`);
      out.push(dim(`    ${short(m.error.statement, 140)}`));
    }
    for (const l of m.locks) {
      out.push(`    ${(l.blocks === "reads and writes" ? red : yellow)(`⏸ blocks ${l.blocks} on ${l.table}`)} for ${duration(l.heldMs)} ${dim(`(${l.mode}, from line ${l.line})`)}`);
    }
    for (const t of m.rewrites) out.push(`    ${yellow(`↻ rewrote every row of ${t}`)}`);
    const slow = m.statements.filter((s) => !s.skipped && s.ms >= 500).sort((a, b) => b.ms - a.ms).slice(0, 3);
    for (const s of slow) out.push(dim(`    ${duration(s.ms)}  line ${s.line}: ${short(s.sql, 90)}`));
    for (const f of m.findings) out.push(`    ${(f.severity === "danger" ? red : yellow)(f.severity === "danger" ? "✖" : "⚠")} line ${f.line}: ${findingText(f)} ${dim(`[${f.rule}]`)}`);
    for (const n of m.notes) out.push(dim(`    note: ${n}`));
  }

  if (r.rowCounts.length) {
    out.push("", bold("Row counts that changed"));
    for (const rc of r.rowCounts) {
      const diff = rc.after - rc.before;
      const s = `${diff > 0 ? "+" : ""}${diff.toLocaleString("en-US")}`;
      out.push(`  ${rc.table}: ${fmt(rc.before, rc.estimated)} → ${fmt(rc.after, rc.estimated)} (${diff < 0 ? red(s) : s})`);
    }
  }
  if (r.schema.length) {
    out.push("", bold("Schema changes"));
    for (const s of r.schema) {
      const sign = s.change === "added" ? green("+") : s.change === "removed" ? red("-") : yellow("~");
      const detail = s.change === "changed" ? `${s.before} → ${s.after}` : (s.after ?? s.before ?? "");
      out.push(`  ${sign} ${s.kind} ${s.name}${detail && s.kind !== "table" ? dim(`  ${short(detail, 90)}`) : ""}`);
    }
  }
  const t = totals(r);
  out.push("");
  out.push(
    `${t.failed ? red(`${t.failed} failed`) : green("no failures")} · ${plural(t.blockingLocks, "blocking lock")} · ${plural(t.dangers, "danger")} · ${plural(t.warnings, "warning")} · rolled back in ${duration(r.totalMs)} total`,
  );
  out.push(dim("Timings come from the copy; production may be slower or faster. Locks blocked nothing here, but would block your app in production for about as long."));
  return out.join("\n");
}

const mdEscape = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** A Markdown report, for a pull request comment or a GitHub Actions job summary. */
export function formatMarkdown(r: RehearsalReport): string {
  const t = totals(r);
  const out: string[] = [];
  const status = t.failed ? "❌" : t.dangers || t.blockingLocks ? "⚠️" : "✅";
  out.push(`### ${status} Migration rehearsal`);
  out.push("", `${headline(r)} Database: \`${r.database.name}\` (Postgres ${r.database.version.split(" ")[0]}).`);
  for (const n of r.notes) out.push("", `> **Note:** ${n}`);
  if (r.migrations.length) {
    out.push("", "| | Migration | Time | Blocks | Findings |", "|---|---|---|---|---|");
    for (const m of r.migrations) {
      const icon = m.status === "ok" ? "✅" : m.status === "failed" ? "❌" : "⏭️";
      const blocks = m.locks.map((l) => `${l.blocks === "reads and writes" ? "reads + writes" : "writes"} on \`${l.table}\` for ${duration(l.heldMs)}`).join("<br>") || "–";
      const f = m.findings.length ? m.findings.map((x) => `${x.severity === "danger" ? "🛑" : "⚠️"} \`${x.rule}\` (line ${x.line})`).join("<br>") : "–";
      out.push(`| ${icon} | \`${m.name}\` | ${m.status === "not-run" ? "not run" : duration(m.ms)} | ${blocks} | ${f} |`);
    }
  }
  const failed = r.migrations.find((m) => m.error);
  if (failed?.error) {
    out.push("", `**\`${failed.name}\` failed at line ${failed.error.line}:** ${mdEscape(failed.error.message)}`);
    if (failed.error.detail) out.push("", mdEscape(failed.error.detail));
    out.push("", "```sql", failed.error.statement, "```");
  }
  const findings = r.migrations.flatMap((m) => m.findings);
  if (findings.length) {
    out.push("", "<details><summary>What the findings mean</summary>", "");
    for (const f of findings) out.push(`- **${f.migration} line ${f.line}, \`${f.rule}\`:** ${findingText(f)}`);
    out.push("", "</details>");
  }
  const rewrites = r.migrations.flatMap((m) => m.rewrites.map((t) => `\`${t}\` (${m.name})`));
  if (rewrites.length) out.push("", `**Tables rewritten:** ${rewrites.join(", ")}`);
  if (r.rowCounts.length) {
    out.push("", "| Table | Rows before | Rows after |", "|---|---:|---:|");
    for (const rc of r.rowCounts) out.push(`| \`${rc.table}\` | ${fmt(rc.before, rc.estimated)} | ${fmt(rc.after, rc.estimated)} |`);
  }
  if (r.schema.length) {
    out.push("", `<details><summary>${plural(r.schema.length, "schema change")}</summary>`, "", "```diff");
    for (const s of r.schema) {
      const sign = s.change === "added" ? "+" : s.change === "removed" ? "-" : "~";
      out.push(`${sign} ${s.kind} ${s.name}${s.kind === "table" ? "" : `  ${s.change === "changed" ? `${s.before} → ${s.after}` : (s.after ?? s.before)}`}`);
    }
    out.push("```", "", "</details>");
  }
  out.push("", "<sub>Rehearsed on a copy with [ohan-rehearse](https://github.com/Nyakito/ohan-rehearse), then rolled back. Timings are from the copy.</sub>");
  return out.join("\n");
}

/** A lint-only report for the terminal. */
export function formatFindings(findings: Finding[], options: { color?: boolean } = {}): string {
  const c = options.color ?? false;
  const red = (s: string) => (c ? `\u001b[31m${s}\u001b[0m` : s);
  const yellow = (s: string) => (c ? `\u001b[33m${s}\u001b[0m` : s);
  const dim = (s: string) => (c ? `\u001b[2m${s}\u001b[0m` : s);
  if (!findings.length) return "No risky statements found.";
  const lines: string[] = [];
  let last = "";
  for (const f of findings) {
    if (f.migration !== last) {
      lines.push(`${f.migration ?? "SQL"}`);
      last = f.migration ?? "";
    }
    lines.push(`  ${f.severity === "danger" ? red("✖ danger ") : yellow("⚠ warning")} line ${f.line}: ${f.message}`);
    lines.push(`    ${dim("fix:")} ${f.fix} ${dim(`[${f.rule}]`)}`);
    lines.push(dim(`    ${short(f.statement, 110)}`));
  }
  const d = findings.filter((f) => f.severity === "danger").length;
  lines.push("", `${plural(d, "danger")}, ${plural(findings.length - d, "warning")}.`);
  return lines.join("\n");
}
