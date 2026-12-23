// Normal workflow vs token-saver on real files and real command output.
// Token counts use the same estimator as the server (about 4 chars per token).
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { estimateTokens as tok } from "../dist/text.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "token-saver-bench-"));
const work = path.join(home, "repo");
fs.cpSync(path.join(root, "src"), path.join(work, "src"), { recursive: true });
fs.copyFileSync(path.join(root, "README.md"), path.join(work, "README.md"));
fs.copyFileSync(path.join(root, "package.json"), path.join(work, "package.json"));

const client = new Client({ name: "bench", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "dist", "index.js")],
    env: {
      ...process.env,
      TOKEN_SAVER_HOME: home,
      TOKEN_SAVER_MODEL_DIR: path.join(os.homedir(), ".token-saver", "models"),
      TOKEN_SAVER_EMBED_TIMEOUT_MS: "180000",
    },
  }),
);
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 240_000 });
  return r.content.map((c) => c.text).join("\n");
};

const rows = [];
const add = (scenario, normal, saver) => rows.push({ scenario, normal, saver });

// 1. Read every source file twice in one chat
{
  const s = (await call("session_start", { goal: "understand the codebase" })).match(/session_id: (\S+)/)[1];
  let normal = 0;
  let saver = 0;
  for (const f of fs.readdirSync(path.join(work, "src"))) {
    const p = path.join(work, "src", f);
    const full = fs.readFileSync(p, "utf8");
    normal += 2 * tok(full);
    const first = await call("file_read", { path: p, session_id: s });
    saver += tok(first);
    if (/Large file, showing outline/.test(first)) {
      saver += tok(await call("file_read", { path: p, mode: "lines", start_line: 1, end_line: 80 }));
    }
    saver += tok(await call("file_read", { path: p, session_id: s }));
  }
  add("Read 14 source files, then revisit them", normal, saver);

  // 2. Edit a file and read it again
  const target = path.join(work, "src", "session.ts");
  fs.appendFileSync(target, "\nexport const BRIEF_VERSION = 2;\n");
  add("Re-read a file after a small edit", tok(fs.readFileSync(target, "utf8")), tok(await call("file_read", { path: target, session_id: s })));

  // Work on one function in a large file
  const big = path.join(work, "src", "memory.ts");
  const outlineRead = await call("file_read", { path: big, mode: "outline" });
  const symbolRead = await call("file_read", { path: big, symbol: "recall" });
  add("Change one function in a large file (outline + symbol)", tok(fs.readFileSync(big, "utf8")), tok(outlineRead) + tok(symbolRead));
}

// 3. Real failing npm output (verbose install of a package that does not exist)
{
  let out = "";
  try {
    execSync("npm install this-package-does-not-exist-ts-bench-9 --verbose --no-audit --no-fund", {
      cwd: home,
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch (e) {
    out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
  }
  const c = await call("compress_text", { text: out, max_tokens: 400 });
  const ref = c.match(/ref (r_\w+)/)[1];
  const ex = await call("expand_ref", { ref, grep: "E404|ERR", context: 1, max_tokens: 400 });
  add(`Failing npm install log (${out.split("\n").length} lines)`, tok(out), tok(c) + tok(ex));
}

// 4. Real long command output (full dependency tree)
{
  const out = execSync("npm ls --all", { cwd: root, encoding: "utf8" });
  add(`npm ls --all output (${out.split("\n").length} lines)`, tok(out), tok(await call("compress_text", { text: out, max_tokens: 400 })));
}

// 5. New chat: regain project context
{
  const readme = fs.readFileSync(path.join(work, "README.md"), "utf8");
  const pkg = fs.readFileSync(path.join(work, "package.json"), "utf8");
  await call("memory_retain", { content: readme, kind: "note", tags: ["readme"] });
  await call("memory_retain", { content: "The user prefers short answers in English, Urdu and Hindi.", kind: "preference" });
  const s = (await call("session_start", { goal: "add a new install option to the CLI" })).match(/session_id: (\S+)/)[1];
  await call("session_end", {
    session_id: s,
    summary: "Added --no-hook option to setup. Next: document it in README.",
    facts: [{ content: "CLI commands live in src/cli.ts; setup and uninstall edit ~/.cursor/mcp.json and hooks.json.", kind: "fact" }],
  });
  const brief = await call("session_start", { goal: "document the new setup option in the README" });
  add("New chat: regain project context (README + package.json vs brief)", tok(readme) + tok(pkg), tok(brief));
}

// Fixed cost per model request: tool schemas + server instructions + hook context
const { tools } = await client.listTools();
const { USAGE_RULE } = await import("../dist/instructions.js");
const overhead = tok(JSON.stringify(tools)) + tok(client.getInstructions() ?? "") + tok(USAGE_RULE);
await client.close();
try {
  fs.rmSync(home, { recursive: true, force: true });
} catch {
  /* Windows may hold the WAL file briefly */
}

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
console.log(`\n${pad("Scenario", 62)}${lpad("Normal", 9)}${lpad("Plugin", 9)}${lpad("Saved", 8)}`);
console.log("-".repeat(88));
let tn = 0;
let ts = 0;
for (const r of rows) {
  tn += r.normal;
  ts += r.saver;
  console.log(`${pad(r.scenario, 62)}${lpad(r.normal, 9)}${lpad(r.saver, 9)}${lpad(Math.round((1 - r.saver / r.normal) * 100) + "%", 8)}`);
}
console.log("-".repeat(88));
console.log(`${pad("Total", 62)}${lpad(tn, 9)}${lpad(ts, 9)}${lpad(Math.round((1 - ts / tn) * 100) + "%", 8)}`);
console.log(`\nPlugin fixed cost: ~${overhead} tokens per model request (tool schemas + instructions + hook).`);
console.log(`Break-even: the savings above cover ~${Math.floor((tn - ts) / overhead)} model requests of overhead.`);
