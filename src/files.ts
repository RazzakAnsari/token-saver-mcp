import fs from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import { config } from "./config.js";
import { db, now, recordSaving } from "./db.js";
import { findSymbol, languageFor, outline } from "./outline.js";
import { estimateTokens, sha1 } from "./text.js";

export type ReadMode = "auto" | "full" | "outline" | "lines";

export interface ReadOptions {
  path: string;
  mode?: ReadMode;
  start_line?: number;
  end_line?: number;
  session_id?: string;
  force?: boolean;
  symbol?: string;
}

function resolveAllowed(p: string): string {
  const abs = path.resolve(p);
  if (config.roots.length > 0) {
    const lower = abs.toLowerCase();
    const ok = config.roots.some((r) => {
      const root = r.toLowerCase();
      return lower === root || lower.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
    });
    if (!ok) throw new Error(`path is outside TOKEN_SAVER_ROOTS: ${abs}`);
  }
  return abs;
}

function numbered(lines: string[], start: number): string {
  return lines.map((l, i) => `${start + i}| ${l}`).join("\n");
}

export function readFileCached(o: ReadOptions): string {
  const abs = resolveAllowed(o.path);
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new Error(`not a file: ${abs}`);
  if (stat.size > config.maxFileBytes) throw new Error(`file too large (${stat.size} bytes); use mode=lines on a smaller file or raise TOKEN_SAVER_MAX_FILE_BYTES`);

  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new Error(`binary file, not shown: ${abs}`);
  const content = buf.toString("utf8");
  const hash = sha1(content).slice(0, 16);
  const lines = content.split(/\r?\n/);
  const fullTokens = estimateTokens(content);
  const t = now();

  db.prepare("INSERT OR IGNORE INTO file_snaps(hash, content, created_at) VALUES (?, ?, ?)").run(hash, content, t);

  const mode = o.mode ?? "auto";
  const header = `${abs} (${lines.length} lines, ~${fullTokens} tokens, hash ${hash})`;
  let body: string;
  let deliveredFull = false;

  if (o.symbol) {
    const found = findSymbol(content, o.symbol, languageFor(abs));
    if (!found) {
      body = `${header}\nsymbol "${o.symbol}" not found. Outline:\n${outline(content, languageFor(abs)).join("\n")}`;
    } else {
      body = `${header}\n${o.symbol} (lines ${found.start}-${found.end}):\n${numbered(lines.slice(found.start - 1, found.end), found.start)}`;
    }
  } else if (mode === "lines") {
    const start = Math.max(1, o.start_line ?? 1);
    const end = Math.min(lines.length, o.end_line ?? start + 199);
    body = `${header}\nlines ${start}-${end}:\n${numbered(lines.slice(start - 1, end), start)}`;
  } else if (mode === "outline") {
    body = `${header}\noutline:\n${outline(content, languageFor(abs)).join("\n") || "(no symbols found)"}`;
  } else {
    const seen = o.session_id && !o.force
      ? (db.prepare("SELECT hash, seen_at FROM file_seen WHERE session_id = ? AND path = ?").get(o.session_id, abs) as
          | { hash: string; seen_at: number }
          | undefined)
      : undefined;

    if (seen && seen.hash === hash) {
      body = `${header}\nUNCHANGED since you read it in this session at ${new Date(seen.seen_at).toLocaleTimeString()}. Pass force=true if it is no longer in your context.`;
    } else if (seen) {
      const old = db.prepare("SELECT content FROM file_snaps WHERE hash = ?").get(seen.hash) as { content: string } | undefined;
      const patch = old ? createTwoFilesPatch("before", "after", old.content, content, seen.hash, hash, { context: 2 }) : null;
      if (patch && estimateTokens(patch) < fullTokens * 0.6) {
        body = `${header}\nCHANGED since your last read; unified diff:\n${patch}`;
      } else {
        body = `${header}\n${numbered(lines, 1)}`;
      }
      deliveredFull = true;
    } else if (mode === "auto" && fullTokens > config.largeFileTokens) {
      const entries = outline(content, languageFor(abs));
      body = `${header}\nLarge file, showing outline. Use symbol=<name> for one function/class, mode=lines for a range, or mode=full.\n${entries.join("\n") || "(no symbols found)"}`;
    } else {
      body = `${header}\n${numbered(lines, 1)}`;
      deliveredFull = true;
    }

    if (o.session_id && deliveredFull) {
      db.prepare(
        "INSERT INTO file_seen(session_id, path, hash, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, path) DO UPDATE SET hash = excluded.hash, seen_at = excluded.seen_at",
      ).run(o.session_id, abs, hash, t);
    }
  }

  recordSaving("file_read", fullTokens, estimateTokens(body));
  return body;
}
