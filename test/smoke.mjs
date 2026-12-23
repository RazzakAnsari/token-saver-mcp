import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "token-saver-test-"));
const sharedModels = path.join(os.homedir(), ".token-saver", "models");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "dist", "index.js")],
  env: {
    ...process.env,
    TOKEN_SAVER_HOME: home,
    TOKEN_SAVER_MODEL_DIR: sharedModels,
    TOKEN_SAVER_EMBED_TIMEOUT_MS: "180000",
    TOKEN_SAVER_EMBEDDINGS: process.env.TOKEN_SAVER_EMBEDDINGS ?? "on",
  },
  stderr: "inherit",
});
const client = new Client({ name: "smoke", version: "0.0.0" }, { capabilities: { roots: {} } });
client.setRequestHandler(ListRootsRequestSchema, () => ({
  roots: [{ uri: pathToFileURL(path.join(home, "My Project")).href, name: "My Project" }],
}));
await client.connect(transport);
assert.match(client.getInstructions() ?? "", /session_start/);

async function call(name, args) {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 240_000 });
  const text = r.content.map((c) => c.text).join("\n");
  if (r.isError) throw new Error(`${name} failed: ${text}`);
  return text;
}

const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));
assert.equal(tools.length, 9);

console.log("\n# retain");
console.log(await call("memory_retain", { content: "The user prefers TypeScript with strict mode and pnpm.", kind: "preference", importance: 0.9 }));
console.log(await call("memory_retain", { content: "Project database is PostgreSQL 16 hosted on Neon.", key: "db.engine", tags: ["infra"] }));
console.log(await call("memory_retain", { content: "Deployments run on Cloudflare Workers via wrangler deploy.", kind: "decision", tags: ["infra"] }));
const dup = await call("memory_retain", { content: "the user prefers typescript with strict mode and pnpm", kind: "preference" });
console.log(dup);
assert.match(dup, /duplicate/);
const replaced = await call("memory_retain", { content: "Project database moved to SQLite (Turso).", key: "db.engine", tags: ["infra"] });
console.log(replaced);
assert.match(replaced, /replaced/);

const semantic = (process.env.TOKEN_SAVER_EMBEDDINGS ?? "on") !== "off";
const recallQuery = semantic ? "which datastore do we use?" : "what database do we use?";
console.log(`\n# recall (${semantic ? "semantic" : "keyword"}: '${recallQuery}')`);
const rec = await call("memory_recall", { query: recallQuery, top_k: 3 });
console.log(rec);
assert.match(rec, /SQLite/);
assert.doesNotMatch(rec, /PostgreSQL/);
assert.doesNotMatch(rec, /TypeScript/);
assert.equal(await call("memory_recall", { query: "favourite pizza toppings" }), "(no matching memories)");

console.log("\n# reflect");
console.log(await call("memory_reflect", { query: "how do we deploy and what is the infra" }));

console.log("\n# session_start");
const brief = await call("session_start", { goal: "add a new API route and deploy it" });
console.log(brief);
const sessionId = brief.match(/session_id: (\S+)/)[1];

console.log("\n# file_read caching");
const sample = path.join(home, "sample.ts");
fs.writeFileSync(sample, Array.from({ length: 60 }, (_, i) => `export function fn${i}(x: number) {\n  return x + ${i};\n}`).join("\n"));
const first = await call("file_read", { path: sample, session_id: sessionId });
const second = await call("file_read", { path: sample, session_id: sessionId });
console.log(second);
assert.match(second, /UNCHANGED/);
fs.appendFileSync(sample, "\nexport const added = 1;\n");
const third = await call("file_read", { path: sample, session_id: sessionId });
console.log(third.split("\n").slice(0, 12).join("\n"));
assert.match(third, /diff/);
console.log(`first read ${first.length} chars, unchanged ${second.length} chars, diff ${third.length} chars`);
console.log((await call("file_read", { path: sample, mode: "outline" })).split("\n").slice(0, 5).join("\n"));
const sym = await call("file_read", { path: sample, symbol: "fn5" });
console.log(sym);
assert.match(sym, /lines 16-18/);
assert.doesNotMatch(sym, /fn6/);

console.log("\n# preferences are shared across projects");
const otherProject = await call("memory_recall", { query: "typescript strict pnpm", bank: "another-project" });
console.log(otherProject);
assert.match(otherProject, /\|global\].*TypeScript/);

console.log("\n# compress log");
const log = [
  ...Array.from({ length: 300 }, (_, i) => `2026-12-23T10:${String(i % 60).padStart(2, "0")}:00Z INFO request ${i} ok in ${i % 50}ms`),
  "2026-12-23T10:59:59Z ERROR connection refused to db:5432",
  "    at connect (db.ts:42:7)",
  ...Array.from({ length: 50 }, (_, i) => `2026-12-23T11:00:${String(i).padStart(2, "0")}Z INFO retry ${i}`),
].join("\n");
const c = await call("compress_text", { text: log, max_tokens: 200 });
console.log(c);
assert.match(c, /connection refused/);
const ref = c.match(/ref (r_\w+)/)[1];
const ex = await call("expand_ref", { ref, grep: "ERROR", context: 1 });
console.log(ex);
assert.match(ex, /db\.ts:42/);

console.log("\n# session_end");
console.log(
  await call("session_end", {
    session_id: sessionId,
    summary: "Added /health route and deployed to Workers. Next: add auth middleware.",
    facts: [{ content: "API routes live in src/routes and are registered in src/router.ts.", kind: "fact", tags: ["code"] }],
  }),
);

console.log("\n# admin");
const status = await call("memory_admin", { action: "status" });
console.log(status);
assert.match(status, /default bank: my-project/);
console.log(await call("memory_admin", { action: "banks" }));
console.log(await call("memory_admin", { action: "maintain" }));
console.log(await call("memory_admin", { action: "stats" }));
const exported = await call("memory_admin", { action: "export" });
console.log(exported);
assert.ok(fs.existsSync(exported.replace("exported to ", "").trim()));

const brief2 = await call("session_start", { goal: "continue the API work" });
console.log("\n# next session brief\n" + brief2);
assert.match(brief2, /Recent sessions/);

await client.close();
try {
  fs.rmSync(home, { recursive: true, force: true });
} catch {
  /* Windows may hold the WAL file briefly */
}
console.log("\nALL SMOKE TESTS PASSED");
