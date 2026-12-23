import { db } from "./db.js";

export function savingsReport(days = 30): string {
  const since = Date.now() - days * 86_400_000;
  const rows = db
    .prepare(
      `SELECT tool, COUNT(*) AS calls, SUM(before_tokens) AS before, SUM(after_tokens) AS after
       FROM stats WHERE at >= ? GROUP BY tool ORDER BY tool`,
    )
    .all(since) as { tool: string; calls: number; before: number; after: number }[];
  if (rows.length === 0) return `No measured savings in the last ${days} days yet.`;
  let totalBefore = 0;
  let totalAfter = 0;
  const lines = rows.map((r) => {
    totalBefore += r.before;
    totalAfter += r.after;
    const pct = r.before ? Math.round((1 - r.after / r.before) * 100) : 0;
    return `${r.tool}: ${r.calls} calls, ~${r.before} → ~${r.after} tokens (${pct}% saved)`;
  });
  const pct = totalBefore ? Math.round((1 - totalAfter / totalBefore) * 100) : 0;
  lines.push(`total: ~${totalBefore - totalAfter} tokens saved (${pct}%) in ${days} days`);
  return lines.join("\n");
}
