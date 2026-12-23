import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const home = path.resolve(process.env.TOKEN_SAVER_HOME || path.join(os.homedir(), ".token-saver"));
export function bankName(dir) {
    const name = path.basename(dir.replace(/[\\/]+$/, "")).toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
    return name || null;
}
const PROJECT_MARKERS = [".git", "package.json", "pyproject.toml", "go.mod", "Cargo.toml", "composer.json", ".cursor"];
/** Explicit bank > workspace passed by the client (${workspaceFolder}) > cwd if it looks like a project > "default". */
function detectBank() {
    if (process.env.TOKEN_SAVER_BANK)
        return process.env.TOKEN_SAVER_BANK;
    const ws = process.env.TOKEN_SAVER_WORKSPACE;
    if (ws && !ws.includes("${")) {
        const b = bankName(ws);
        if (b)
            return b;
    }
    const cwd = process.cwd();
    if (path.resolve(cwd) !== path.resolve(os.homedir()) && PROJECT_MARKERS.some((m) => fs.existsSync(path.join(cwd, m)))) {
        const b = bankName(cwd);
        if (b)
            return b;
    }
    return "default";
}
export const config = {
    home,
    dbPath: path.join(home, "memory.db"),
    modelDir: path.resolve(process.env.TOKEN_SAVER_MODEL_DIR || path.join(home, "models")),
    exportDir: path.join(home, "exports"),
    embeddings: (process.env.TOKEN_SAVER_EMBEDDINGS || "on").toLowerCase() !== "off",
    embedModel: process.env.TOKEN_SAVER_EMBED_MODEL || "Xenova/all-MiniLM-L6-v2",
    embedTimeoutMs: Number(process.env.TOKEN_SAVER_EMBED_TIMEOUT_MS || 8000),
    defaultBank: detectBank(),
    globalBank: "global",
    roots: (process.env.TOKEN_SAVER_ROOTS || "")
        .split(path.delimiter)
        .filter(Boolean)
        .map((r) => path.resolve(r)),
    largeFileTokens: Number(process.env.TOKEN_SAVER_LARGE_FILE_TOKENS || 2500),
    maxFileBytes: Number(process.env.TOKEN_SAVER_MAX_FILE_BYTES || 5 * 1024 * 1024),
};
fs.mkdirSync(config.home, { recursive: true });
