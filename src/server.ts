import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { config } from "./config.js";
import { compress, expand } from "./compress.js";
import { embedderStatus, loadEmbedder } from "./embed.js";
import { readFileCached } from "./files.js";
import { USAGE_RULE } from "./instructions.js";
import {
  MEMORY_KINDS,
  banks,
  exportBank,
  forget,
  formatHits,
  history,
  listMemories,
  maintain,
  recall,
  reflect,
  retain,
  type MemoryKind,
} from "./memory.js";
import { sessionEnd, sessionStart } from "./session.js";
import { savingsReport } from "./stats.js";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function wrap<A>(fn: (args: A) => Promise<string> | string): (args: A) => Promise<ToolResult> {
  return async (args: A) => {
    try {
      return { content: [{ type: "text", text: await fn(args) }] };
    } catch (err) {
      return { content: [{ type: "text", text: `error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  };
}

/** Limits are enforced here rather than in the schema: schemas are sent with every model request. */
function clamp(v: number | undefined, min: number, max: number): number | undefined {
  return v === undefined ? undefined : Math.min(max, Math.max(min, Math.round(v)));
}

function asKind(v: string | undefined): MemoryKind | undefined {
  return v && (MEMORY_KINDS as readonly string[]).includes(v) ? (v as MemoryKind) : undefined;
}

const kind = z.enum(MEMORY_KINDS).optional();
const str = z.string().optional();
const num = z.number().optional();
const strs = z.array(z.string()).optional();

function retainSummary(r: { id: number; status: string; superseded: number[] }[]): string {
  return r.map((x) => `#${x.id} ${x.status}${x.superseded.length ? ` (replaced #${x.superseded.join(",#")})` : ""}`).join(", ");
}

function bankFromRoot(uri: string): string | null {
  try {
    const dir = uri.startsWith("file:") ? fileURLToPath(uri) : uri;
    const name = path.basename(dir.replace(/[\\/]+$/, "")).toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
    return name || null;
  } catch {
    return null;
  }
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "token-saver", version: "0.1.0" }, { instructions: USAGE_RULE });

  server.server.oninitialized = () => {
    if (process.env.TOKEN_SAVER_BANK || !server.server.getClientCapabilities()?.roots) return;
    server.server
      .listRoots(undefined, { timeout: 5000 })
      .then(({ roots }) => {
        const bank = roots[0] ? bankFromRoot(roots[0].uri) : null;
        if (bank) config.defaultBank = bank;
      })
      .catch(() => {});
  };

  server.registerTool(
    "session_start",
    {
      description: "Call first on a task. Returns a short memory brief and session_id.",
      inputSchema: { goal: z.string(), bank: str, token_budget: num },
    },
    wrap(({ goal, bank, token_budget }) => sessionStart(goal, bank, clamp(token_budget, 100, 4000))),
  );

  server.registerTool(
    "session_end",
    {
      description: "Call when a task ends: 2-5 sentence summary plus durable facts. key replaces older facts with the same key.",
      inputSchema: {
        session_id: z.string(),
        summary: z.string(),
        facts: z.array(z.object({ content: z.string(), kind, key: str })).optional(),
      },
    },
    wrap(async ({ session_id, summary, facts }) => {
      const r = await sessionEnd(session_id, summary, facts);
      return `session closed. summary #${r.summaryId ?? "-"}${r.facts.length ? `; facts: ${retainSummary(r.facts)}` : ""}`;
    }),
  );

  server.registerTool(
    "memory_retain",
    {
      description: "Save a fact/preference/decision locally. Duplicates merge; key (e.g. db.engine) replaces older values.",
      inputSchema: { content: z.string(), bank: str, kind, key: str, tags: strs, importance: num, ttl_days: num },
    },
    wrap(async (a) =>
      retainSummary(
        await retain({
          ...a,
          importance: a.importance === undefined ? undefined : Math.min(1, Math.max(0, a.importance)),
          ttl_days: a.ttl_days && a.ttl_days > 0 ? a.ttl_days : undefined,
        }),
      ),
    ),
  );

  server.registerTool(
    "memory_recall",
    {
      description: "Search local memory (keyword + semantic). Returns top matches within a token budget.",
      inputSchema: { query: z.string(), bank: str, top_k: num, token_budget: num },
    },
    wrap(async (a) =>
      formatHits(
        await recall({ query: a.query, bank: a.bank, top_k: clamp(a.top_k, 1, 30), token_budget: clamp(a.token_budget, 50, 8000) }),
      ),
    ),
  );

  server.registerTool(
    "memory_reflect",
    {
      description: "Condense what memory knows about a question into a few cited bullets.",
      inputSchema: { query: z.string(), bank: str, token_budget: num },
    },
    wrap(({ query, bank, token_budget }) => reflect(query, bank, clamp(token_budget, 50, 4000))),
  );

  server.registerTool(
    "memory_admin",
    {
      description: "action: list | forget (ids or key) | history (ids[0]) | banks | maintain | export | stats | status",
      inputSchema: {
        action: z.enum(["list", "forget", "history", "banks", "maintain", "export", "stats", "status"]),
        bank: str,
        kind: str,
        ids: z.array(z.number()).optional(),
        key: str,
        limit: num,
      },
    },
    wrap(async (a) => {
      switch (a.action) {
        case "list": {
          const rows = listMemories(a.bank, asKind(a.kind), clamp(a.limit, 1, 200) ?? 20, 0);
          return rows.length ? formatHits(rows) : "(empty)";
        }
        case "forget": {
          if (!a.ids?.length && !a.key) throw new Error("forget needs ids or key");
          return `deleted ${forget(a.ids ?? [], a.key, a.bank)} memories`;
        }
        case "history": {
          if (!a.ids?.[0]) throw new Error("history needs ids: [id]");
          const h = history(a.ids[0]);
          return h.length ? h.map((x) => `${new Date(x.replaced_at).toISOString()}: ${x.content}`).join("\n") : "(no previous versions)";
        }
        case "banks": {
          const b = banks();
          return b.length ? b.map((x) => `${x.bank}: ${x.active} active / ${x.total} total`).join("\n") : "(no banks yet)";
        }
        case "maintain":
          return JSON.stringify(await maintain(a.bank));
        case "export":
          return `exported to ${exportBank(a.bank)}`;
        case "stats":
          return savingsReport(clamp(a.limit, 1, 3650) ?? 30);
        case "status":
          return `data: ${config.dbPath}\ndefault bank: ${config.defaultBank}\nembeddings: ${embedderStatus()}\nfile roots: ${config.roots.length ? config.roots.join(", ") : "unrestricted"}`;
      }
    }),
  );

  server.registerTool(
    "compress_text",
    {
      description: "Shrink long logs/JSON/code/prose (>100 lines). Original kept locally; use expand_ref for exact lines.",
      inputSchema: { text: z.string(), mode: z.enum(["auto", "log", "code", "json", "prose"]).optional(), max_tokens: num, query: str },
    },
    wrap(({ text, mode, max_tokens, query }) => {
      const r = compress(text, mode, clamp(max_tokens, 50, 8000), query);
      return `[${r.mode} ~${r.before}→~${r.after} tokens, ref ${r.ref}]\n${r.text}`;
    }),
  );

  server.registerTool(
    "expand_ref",
    {
      description: "Exact lines from a compress_text ref, by line range or regex grep.",
      inputSchema: { ref: z.string(), start_line: num, end_line: num, grep: str, context: num },
    },
    wrap((a) =>
      expand({
        ref: a.ref,
        start_line: clamp(a.start_line, 1, Number.MAX_SAFE_INTEGER),
        end_line: clamp(a.end_line, 1, Number.MAX_SAFE_INTEGER),
        grep: a.grep,
        context: clamp(a.context, 0, 20),
      }),
    ),
  );

  server.registerTool(
    "file_read",
    {
      description: "Read a file. symbol=<name> returns one function/class. With session_id, unchanged files return UNCHANGED and edits a diff. Large files return an outline; force=true for full.",
      inputSchema: {
        path: z.string(),
        symbol: str,
        mode: z.enum(["auto", "full", "outline", "lines"]).optional(),
        start_line: num,
        end_line: num,
        session_id: str,
        force: z.boolean().optional(),
      },
    },
    wrap((a) =>
      readFileCached({
        ...a,
        start_line: clamp(a.start_line, 1, Number.MAX_SAFE_INTEGER),
        end_line: clamp(a.end_line, 1, Number.MAX_SAFE_INTEGER),
      }),
    ),
  );

  return server;
}

export async function runStdio(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  if (config.embeddings) setTimeout(() => void loadEmbedder(), 1500).unref();
}
