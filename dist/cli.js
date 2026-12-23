import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const entry = path.join(projectRoot, "dist", "index.js");
const ruleTemplate = path.join(projectRoot, "templates", "token-saver.mdc");
const globalMcpFile = path.join(os.homedir(), ".cursor", "mcp.json");
const dataHome = path.resolve(process.env.TOKEN_SAVER_HOME || path.join(os.homedir(), ".token-saver"));
const SERVER_NAME = "token-saver";
function serverEntry(env = {}) {
    return { command: "node", args: [entry], ...(Object.keys(env).length ? { env } : {}) };
}
function readMcpJson(file) {
    if (!fs.existsSync(file))
        return {};
    const raw = fs.readFileSync(file, "utf8").trim();
    return raw ? JSON.parse(raw) : {};
}
function writeMcpJson(file, json) {
    if (fs.existsSync(file))
        fs.copyFileSync(file, `${file}.bak`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
}
function addServer(file, env) {
    const json = readMcpJson(file);
    json.mcpServers = { ...(json.mcpServers ?? {}), [SERVER_NAME]: serverEntry(env) };
    writeMcpJson(file, json);
}
function removeServer(file) {
    const json = readMcpJson(file);
    if (!json.mcpServers?.[SERVER_NAME])
        return false;
    delete json.mcpServers[SERVER_NAME];
    writeMcpJson(file, json);
    return true;
}
function flag(args, name) {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
}
const HELP = `token-saver-mcp

Usage:
  token-saver-mcp                         Start the MCP server on stdio
  token-saver-mcp setup                   Install globally for Cursor (every project)
  token-saver-mcp setup --project <dir>   Install for one project (+ .cursor/rules/token-saver.mdc)
  token-saver-mcp uninstall               Remove the global Cursor entry
  token-saver-mcp uninstall --project <dir>
  token-saver-mcp uninstall --purge       Also delete all saved memory (${dataHome})
  token-saver-mcp config                  Print a config snippet for any MCP client
  token-saver-mcp stats [days]            Show measured token savings
  token-saver-mcp maintain [bank]         Dedupe, expire and backfill embeddings
  token-saver-mcp export [bank]           Export a bank to JSON

Environment:
  TOKEN_SAVER_HOME        Data folder (default ~/.token-saver)
  TOKEN_SAVER_BANK        Fixed memory bank (default: current project folder name)
  TOKEN_SAVER_EMBEDDINGS  "off" for keyword-only search
  TOKEN_SAVER_ROOTS       Restrict file_read to these folders (separated by "${path.delimiter}")
`;
function setup(args) {
    const project = flag(args, "--project");
    const bank = flag(args, "--bank");
    if (project) {
        const dir = path.resolve(project);
        const mcpFile = path.join(dir, ".cursor", "mcp.json");
        addServer(mcpFile, { TOKEN_SAVER_BANK: bank ?? path.basename(dir).toLowerCase() });
        const ruleFile = path.join(dir, ".cursor", "rules", "token-saver.mdc");
        fs.mkdirSync(path.dirname(ruleFile), { recursive: true });
        fs.copyFileSync(ruleTemplate, ruleFile);
        console.log(`Updated ${mcpFile}\nWrote ${ruleFile}`);
    }
    else {
        addServer(globalMcpFile, bank ? { TOKEN_SAVER_BANK: bank } : {});
        console.log(`Updated ${globalMcpFile}\n` +
            "token-saver is now available in every Cursor project. Each project gets its own memory bank automatically.");
    }
    console.log("Restart Cursor (or toggle token-saver in Settings > MCP) to load it.");
}
function uninstall(args) {
    const project = flag(args, "--project");
    if (project) {
        const dir = path.resolve(project);
        const removed = removeServer(path.join(dir, ".cursor", "mcp.json"));
        const ruleFile = path.join(dir, ".cursor", "rules", "token-saver.mdc");
        if (fs.existsSync(ruleFile))
            fs.rmSync(ruleFile);
        console.log(removed ? `Removed token-saver from ${dir}` : `token-saver was not configured in ${dir}`);
    }
    else {
        console.log(removeServer(globalMcpFile) ? `Removed token-saver from ${globalMcpFile}` : "No global Cursor entry found.");
    }
    if (args.includes("--purge")) {
        fs.rmSync(dataHome, { recursive: true, force: true });
        console.log(`Deleted ${dataHome}`);
    }
    else {
        console.log(`Your memory is kept in ${dataHome} (add --purge to delete it).`);
    }
}
export async function runCli(cmd, args) {
    // "setup cursor ..." is accepted as an alias for "setup ..."
    if ((cmd === "setup" || cmd === "uninstall") && args[0] === "cursor")
        args = args.slice(1);
    switch (cmd) {
        case "config":
            console.log(JSON.stringify({ mcpServers: { [SERVER_NAME]: serverEntry() } }, null, 2));
            return;
        case "setup":
        case "install":
            setup(args);
            return;
        case "uninstall":
        case "remove":
            uninstall(args);
            return;
        case "stats": {
            const { savingsReport } = await import("./stats.js");
            console.log(savingsReport(Number(args[0] ?? 30)));
            return;
        }
        case "maintain": {
            const { maintain } = await import("./memory.js");
            console.log(JSON.stringify(await maintain(args[0]), null, 2));
            return;
        }
        case "export": {
            const { exportBank } = await import("./memory.js");
            console.log(exportBank(args[0]));
            return;
        }
        case "help":
        case "--help":
        case "-h":
            console.log(HELP);
            return;
        default:
            console.error(`Unknown command: ${cmd}\n\n${HELP}`);
            process.exitCode = 1;
    }
}
