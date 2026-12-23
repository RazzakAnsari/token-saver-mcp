import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const home = path.resolve(process.env.TOKEN_SAVER_HOME || path.join(os.homedir(), ".token-saver"));
export const config = {
    home,
    dbPath: path.join(home, "memory.db"),
    modelDir: path.resolve(process.env.TOKEN_SAVER_MODEL_DIR || path.join(home, "models")),
    exportDir: path.join(home, "exports"),
    embeddings: (process.env.TOKEN_SAVER_EMBEDDINGS || "on").toLowerCase() !== "off",
    embedModel: process.env.TOKEN_SAVER_EMBED_MODEL || "Xenova/all-MiniLM-L6-v2",
    embedTimeoutMs: Number(process.env.TOKEN_SAVER_EMBED_TIMEOUT_MS || 8000),
    defaultBank: process.env.TOKEN_SAVER_BANK || "default",
    roots: (process.env.TOKEN_SAVER_ROOTS || "")
        .split(path.delimiter)
        .filter(Boolean)
        .map((r) => path.resolve(r)),
    largeFileTokens: Number(process.env.TOKEN_SAVER_LARGE_FILE_TOKENS || 2500),
    maxFileBytes: Number(process.env.TOKEN_SAVER_MAX_FILE_BYTES || 5 * 1024 * 1024),
};
fs.mkdirSync(config.home, { recursive: true });
