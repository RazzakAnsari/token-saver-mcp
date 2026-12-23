#!/usr/bin/env node
// node:sqlite prints an ExperimentalWarning on import; keep stderr clean for MCP hosts.
const originalEmit = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const msg = typeof warning === "string" ? warning : warning.message;
  if (/SQLite is an experimental feature/.test(msg)) return;
  return (originalEmit as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

const [cmd, ...args] = process.argv.slice(2);

if (!cmd || cmd === "serve") {
  const { runStdio } = await import("./server.js");
  await runStdio();
} else {
  const { runCli } = await import("./cli.js");
  await runCli(cmd, args);
}
