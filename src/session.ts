import { config } from "./config.js";
import { db, now } from "./db.js";
import { formatHits, recall, retain, type MemoryKind, type RetainResult } from "./memory.js";
import { estimateTokens, shortId, truncateToTokens } from "./text.js";

export async function sessionStart(goal: string, bank?: string, budget = 800): Promise<string> {
  const b = bank || config.defaultBank;
  const id = `s_${shortId(10)}`;
  db.prepare("INSERT INTO sessions(id, bank, goal, started_at) VALUES (?, ?, ?, ?)").run(id, b, goal, now());

  const parts: string[] = [`session_id: ${id}  bank: ${b}`];
  let used = estimateTokens(parts[0]);

  const prefs = db
    .prepare(
      `SELECT id, bank, kind, tags, content FROM memories WHERE bank IN (?, ?) AND kind = 'preference' AND superseded_by IS NULL
       AND (expires_at IS NULL OR expires_at > ?) ORDER BY importance DESC, hits DESC LIMIT 6`,
    )
    .all(b, config.globalBank, now()) as { id: number; bank: string; kind: string; tags: string; content: string }[];
  if (prefs.length) {
    const block = `## Standing preferences\n${formatHits(prefs)}`;
    const cut = truncateToTokens(block, Math.floor(budget * 0.25));
    parts.push(cut);
    used += estimateTokens(cut);
  }

  const last = db
    .prepare("SELECT goal, summary, ended_at FROM sessions WHERE bank = ? AND summary IS NOT NULL ORDER BY ended_at DESC LIMIT 2")
    .all(b) as { goal: string | null; summary: string; ended_at: number }[];
  if (last.length) {
    const block =
      "## Recent sessions\n" +
      last.map((s) => `- ${new Date(s.ended_at).toISOString().slice(0, 10)} ${s.goal ? `(${s.goal}) ` : ""}${s.summary}`).join("\n");
    const cut = truncateToTokens(block, Math.floor(budget * 0.25));
    parts.push(cut);
    used += estimateTokens(cut);
  }

  const hits = await recall({ query: goal, bank: b, top_k: 8, token_budget: Math.max(150, budget - used - 20) });
  const prefIds = new Set(prefs.map((p) => p.id));
  const shownSummaries = new Set(last.map((s) => s.summary));
  const relevant = hits.filter((h) => !prefIds.has(h.id) && !shownSummaries.has(h.content));
  parts.push(`## Relevant memory\n${formatHits(relevant)}`);
  parts.push("Pass session_id to file_read so unchanged files are not re-sent. Call session_end with a summary when done.");
  return parts.join("\n\n");
}

export interface SessionFact {
  content: string;
  kind?: MemoryKind;
  key?: string;
  tags?: string[];
  importance?: number;
}

export async function sessionEnd(
  sessionId: string,
  summary: string,
  facts: SessionFact[] = [],
): Promise<{ summaryId: number | null; facts: RetainResult[] }> {
  const s = db.prepare("SELECT bank, goal FROM sessions WHERE id = ?").get(sessionId) as
    | { bank: string; goal: string | null }
    | undefined;
  if (!s) throw new Error(`unknown session_id: ${sessionId}`);

  const short = truncateToTokens(summary.trim(), 250);
  db.prepare("UPDATE sessions SET ended_at = ?, summary = ? WHERE id = ?").run(now(), short, sessionId);

  let summaryId: number | null = null;
  if (short) {
    const [r] = await retain({
      content: short,
      bank: s.bank,
      kind: "summary",
      tags: ["session"],
      importance: 0.4,
      source: sessionId,
    });
    summaryId = r?.id ?? null;
  }

  const results: RetainResult[] = [];
  for (const f of facts) {
    const bank = f.kind === "preference" ? undefined : s.bank;
    results.push(...(await retain({ ...f, bank, source: sessionId })));
  }
  db.prepare("DELETE FROM file_seen WHERE session_id = ?").run(sessionId);
  return { summaryId, facts: results };
}
