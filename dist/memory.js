import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { db, now, tx } from "./db.js";
import { dot, embed, fromBlob, toBlob } from "./embed.js";
import { chunkText, estimateTokens, jaccard, normalizeForHash, sha1, splitSentences, tokenSet, tokenize, } from "./text.js";
export const MEMORY_KINDS = ["fact", "preference", "decision", "summary", "note", "code", "todo"];
const NEAR_DUP_COSINE = 0.95;
const NEAR_DUP_JACCARD = 0.85;
const DAY = 86_400_000;
const COLS = "id, bank, kind, content, key, tags, importance, created_at, updated_at, hits";
function active(alias = "") {
    const p = alias ? `${alias}.` : "";
    return `${p}superseded_by IS NULL AND (${p}expires_at IS NULL OR ${p}expires_at > ?)`;
}
// ---------- vector cache (per bank, invalidated on writes) ----------
const vectorCache = new Map();
function bankVectors(bank) {
    let m = vectorCache.get(bank);
    if (m)
        return m;
    m = new Map();
    const rows = db
        .prepare(`SELECT id, embedding FROM memories WHERE bank = ? AND embedding IS NOT NULL AND ${active()}`)
        .all(bank, now());
    for (const r of rows)
        m.set(r.id, fromBlob(r.embedding));
    vectorCache.set(bank, m);
    return m;
}
function invalidate(bank) {
    vectorCache.delete(bank);
}
/** minSim is absolute; matches below relative * best are also dropped (MiniLM scores are compressed). */
function vectorSearch(bank, qv, limit, minSim = 0.15, relative = 0.6) {
    const out = [];
    for (const [id, v] of bankVectors(bank)) {
        const sim = dot(qv, v);
        if (sim >= minSim)
            out.push({ id, sim });
    }
    out.sort((a, b) => b.sim - a.sim);
    const floor = out.length ? out[0].sim * relative : 0;
    return out.filter((o) => o.sim >= floor).slice(0, limit);
}
// ---------- keyword search ----------
function ftsQuery(text) {
    const terms = [...new Set(tokenize(text))].slice(0, 16);
    if (terms.length === 0)
        return null;
    return terms.map((t) => `"${t.replace(/"/g, "")}"${t.length >= 4 ? "*" : ""}`).join(" OR ");
}
function keywordSearch(bank, text, limit) {
    const q = ftsQuery(text);
    if (!q)
        return [];
    const list = Array.isArray(bank) ? bank : [bank];
    const rows = db
        .prepare(`SELECT m.id AS id FROM memories_fts f JOIN memories m ON m.id = f.rowid
       WHERE memories_fts MATCH ? AND m.bank IN (${list.map(() => "?").join(",")}) AND ${active("m")}
       ORDER BY bm25(memories_fts) LIMIT ?`)
        .all(q, ...list, now(), limit);
    return rows.map((r) => r.id);
}
/** The project bank plus the shared global bank (preferences that apply to every project). */
export function scopeBanks(bank) {
    const b = bank || config.defaultBank;
    return b === config.globalBank ? [b] : [b, config.globalBank];
}
// ---------- retain ----------
function mergeTags(a, b = []) {
    const set = new Set([...a.split(","), ...b]
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean));
    return [...set].join(",");
}
function findNearDuplicate(bank, kind, content, vec) {
    const candidates = new Set(keywordSearch(bank, content, 8));
    if (vec)
        for (const c of vectorSearch(bank, vec, 5, NEAR_DUP_COSINE, 0))
            candidates.add(c.id);
    if (candidates.size === 0)
        return null;
    const words = tokenSet(content);
    const vectors = bankVectors(bank);
    let best = null;
    const stmt = db.prepare("SELECT id, kind, content, tags FROM memories WHERE id = ?");
    for (const id of candidates) {
        const row = stmt.get(id);
        if (!row || row.kind !== kind)
            continue;
        const j = jaccard(words, tokenSet(row.content));
        const other = vectors.get(id);
        const cos = vec && other ? dot(vec, other) : 0;
        if (j >= NEAR_DUP_JACCARD || cos >= NEAR_DUP_COSINE) {
            const score = Math.max(j, cos);
            if (!best || score > best.score)
                best = { ...row, score };
        }
    }
    return best;
}
function retainOne(bank, content, input, vec) {
    const t = now();
    const kind = input.kind ?? "fact";
    const hash = sha1(normalizeForHash(content));
    const importance = Math.min(1, Math.max(0, input.importance ?? 0.5));
    const expiresAt = input.ttl_days ? t + input.ttl_days * DAY : null;
    return tx(() => {
        const exact = db
            .prepare(`SELECT id, tags FROM memories WHERE bank = ? AND hash = ? AND ${active()}`)
            .get(bank, hash, t);
        if (exact) {
            db.prepare("UPDATE memories SET hits = hits + 1, updated_at = ?, tags = ?, importance = MAX(importance, ?) WHERE id = ?").run(t, mergeTags(exact.tags, input.tags), importance, exact.id);
            return { id: exact.id, status: "duplicate", superseded: [] };
        }
        const near = input.key ? null : findNearDuplicate(bank, kind, content, vec);
        if (near) {
            db.prepare("INSERT INTO memory_history(memory_id, content, replaced_at) VALUES (?, ?, ?)").run(near.id, near.content, t);
            db.prepare(`UPDATE memories SET content = ?, hash = ?, tags = ?, updated_at = ?, hits = hits + 1,
         importance = MAX(importance, ?), embedding = COALESCE(?, embedding) WHERE id = ?`).run(content, hash, mergeTags(near.tags, input.tags), t, importance, vec ? toBlob(vec) : null, near.id);
            invalidate(bank);
            return { id: near.id, status: "merged", superseded: [] };
        }
        const info = db
            .prepare(`INSERT INTO memories(bank, kind, content, key, tags, importance, hash, created_at, updated_at, expires_at, source, embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(bank, kind, content, input.key ?? null, mergeTags("", input.tags), importance, hash, t, t, expiresAt, input.source ?? null, vec ? toBlob(vec) : null);
        const id = Number(info.lastInsertRowid);
        let superseded = [];
        if (input.key) {
            const old = db
                .prepare(`SELECT id FROM memories WHERE bank = ? AND key = ? AND id != ? AND superseded_by IS NULL`)
                .all(bank, input.key, id);
            superseded = old.map((r) => r.id);
            if (superseded.length) {
                db.prepare(`UPDATE memories SET superseded_by = ? WHERE bank = ? AND key = ? AND id != ? AND superseded_by IS NULL`).run(id, bank, input.key, id);
            }
        }
        invalidate(bank);
        return { id, status: "new", superseded };
    });
}
export async function retain(input) {
    const bank = input.bank || (input.kind === "preference" ? config.globalBank : config.defaultBank);
    const content = input.content.trim();
    if (!content)
        throw new Error("content is empty");
    const pieces = chunkText(content, 300);
    const vecs = await embed(pieces);
    return pieces.map((p, i) => retainOne(bank, p, input, vecs?.[i] ?? null));
}
export async function recall(opts) {
    const banks = scopeBanks(opts.bank);
    const topK = opts.top_k ?? 8;
    const budget = opts.token_budget ?? 800;
    const t = now();
    const pool = Math.max(40, topK * 4);
    const fused = new Map();
    const addRanks = (ids, weight) => ids.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + weight / (60 + rank)));
    if (opts.query.trim()) {
        addRanks(keywordSearch(banks, opts.query, pool), 1);
        const qv = (await embed([opts.query]))?.[0];
        if (qv) {
            const vs = banks.flatMap((b) => vectorSearch(b, qv, pool)).sort((a, b) => b.sim - a.sim);
            addRanks(vs.slice(0, pool).map((v) => v.id), 1);
        }
        if (fused.size === 0)
            return [];
    }
    let rows;
    if (fused.size > 0) {
        const ids = [...fused.keys()];
        rows = db.prepare(`SELECT ${COLS} FROM memories WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids);
    }
    else {
        rows = db
            .prepare(`SELECT ${COLS} FROM memories WHERE bank IN (${banks.map(() => "?").join(",")}) AND ${active()}
         ORDER BY importance DESC, updated_at DESC LIMIT ?`)
            .all(...banks, t, pool);
    }
    const kindFilter = opts.kinds?.length ? new Set(opts.kinds) : null;
    const tagFilter = opts.tags?.map((x) => x.toLowerCase()) ?? [];
    const scored = rows
        .filter((r) => !kindFilter || kindFilter.has(r.kind))
        .filter((r) => tagFilter.every((tag) => r.tags.split(",").includes(tag)))
        .map((r) => {
        const base = fused.get(r.id) ?? 1 / 60;
        const ageDays = (t - r.updated_at) / DAY;
        const recency = Math.pow(0.5, ageDays / 30);
        const usage = Math.log2(2 + r.hits) / 4;
        const score = base * (1 + 0.3 * r.importance) * (0.85 + 0.15 * recency) * (1 + 0.1 * usage);
        return { ...r, score };
    })
        .sort((a, b) => b.score - a.score);
    const picked = [];
    const pickedWords = [];
    let used = 0;
    for (const h of scored) {
        if (picked.length >= topK)
            break;
        const words = tokenSet(h.content);
        if (pickedWords.some((w) => jaccard(w, words) > 0.8))
            continue;
        const cost = estimateTokens(h.content) + 8;
        if (used + cost > budget && picked.length > 0)
            continue;
        picked.push(h);
        pickedWords.push(words);
        used += cost;
    }
    if (picked.length) {
        const stmt = db.prepare("UPDATE memories SET hits = hits + 1, last_access = ? WHERE id = ?");
        for (const h of picked)
            stmt.run(t, h.id);
    }
    return picked;
}
export function formatHits(hits) {
    if (hits.length === 0)
        return "(no matching memories)";
    return hits
        .map((h) => {
        const tags = (h.bank === config.globalBank ? "|global" : "") + (h.tags ? `|${h.tags}` : "");
        return `#${h.id} [${h.kind}${tags}] ${h.content.replace(/\n{3,}/g, "\n\n")}`;
    })
        .join("\n");
}
// ---------- reflect (extractive synthesis, no LLM) ----------
export async function reflect(query, bank, budget = 400) {
    const hits = await recall({ query, bank, top_k: 20, token_budget: 6000 });
    if (hits.length === 0)
        return "(nothing in memory about this yet)";
    const q = tokenSet(query);
    const candidates = [];
    hits.forEach((h, rank) => {
        for (const s of splitSentences(h.content)) {
            const words = tokenSet(s);
            if (words.size === 0)
                continue;
            let overlap = 0;
            for (const w of words)
                if (q.has(w))
                    overlap++;
            const kindBoost = h.kind === "decision" || h.kind === "preference" ? 0.15 : 0;
            const score = overlap / Math.sqrt(words.size) + 0.6 / (rank + 1) + kindBoost;
            candidates.push({ text: s, id: h.id, score });
        }
    });
    candidates.sort((a, b) => b.score - a.score);
    const lines = [];
    const seen = [];
    let used = 0;
    for (const c of candidates) {
        const words = tokenSet(c.text);
        if (seen.some((w) => jaccard(w, words) > 0.7))
            continue;
        const line = `- ${c.text} [#${c.id}]`;
        const cost = estimateTokens(line);
        if (used + cost > budget)
            continue;
        lines.push(line);
        seen.push(words);
        used += cost;
    }
    return lines.join("\n");
}
// ---------- admin ----------
export function listMemories(bank, kind, limit = 20, offset = 0) {
    const b = bank || config.defaultBank;
    const params = [b, now()];
    let where = `bank = ? AND ${active()}`;
    if (kind) {
        where += " AND kind = ?";
        params.push(kind);
    }
    params.push(limit, offset);
    return db
        .prepare(`SELECT ${COLS} FROM memories WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
        .all(...params);
}
export function forget(ids = [], key, bank) {
    const b = bank || config.defaultBank;
    let n = 0;
    tx(() => {
        for (const id of ids) {
            n += Number(db.prepare("DELETE FROM memories WHERE id = ? AND bank = ?").run(id, b).changes);
            db.prepare("DELETE FROM memory_history WHERE memory_id = ?").run(id);
        }
        if (key)
            n += Number(db.prepare("DELETE FROM memories WHERE bank = ? AND key = ?").run(b, key).changes);
    });
    invalidate(b);
    return n;
}
export function history(id) {
    return db
        .prepare("SELECT content, replaced_at FROM memory_history WHERE memory_id = ? ORDER BY replaced_at DESC")
        .all(id);
}
export function banks() {
    return db
        .prepare(`SELECT bank, SUM(CASE WHEN ${active()} THEN 1 ELSE 0 END) AS active, COUNT(*) AS total
       FROM memories GROUP BY bank ORDER BY bank`)
        .all(now());
}
export function exportBank(bank) {
    const b = bank || config.defaultBank;
    const rows = db
        .prepare(`SELECT ${COLS}, superseded_by, expires_at, source FROM memories WHERE bank = ? ORDER BY id`)
        .all(b);
    const sessions = db.prepare("SELECT * FROM sessions WHERE bank = ? ORDER BY started_at").all(b);
    fs.mkdirSync(config.exportDir, { recursive: true });
    const file = path.join(config.exportDir, `${b}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify({ bank: b, exported_at: new Date().toISOString(), memories: rows, sessions }, null, 2));
    return file;
}
export async function maintain(bank) {
    const b = bank || config.defaultBank;
    const t = now();
    const report = { expired: 0, purged_superseded: 0, embedded: 0, deduped: 0, pruned_cache: 0 };
    report.expired = Number(db.prepare("DELETE FROM memories WHERE bank = ? AND expires_at IS NOT NULL AND expires_at <= ?").run(b, t).changes);
    report.purged_superseded = Number(db.prepare("DELETE FROM memories WHERE bank = ? AND superseded_by IS NOT NULL AND updated_at < ?").run(b, t - 30 * DAY).changes);
    const missing = db
        .prepare(`SELECT id, content FROM memories WHERE bank = ? AND embedding IS NULL AND ${active()} LIMIT 500`)
        .all(b, t);
    for (let i = 0; i < missing.length; i += 32) {
        const batch = missing.slice(i, i + 32);
        const vecs = await embed(batch.map((r) => r.content), 60_000);
        if (!vecs)
            break;
        const stmt = db.prepare("UPDATE memories SET embedding = ? WHERE id = ?");
        batch.forEach((r, j) => stmt.run(toBlob(vecs[j]), r.id));
        report.embedded += batch.length;
    }
    invalidate(b);
    const rows = db
        .prepare(`SELECT id, kind, tags, hits, updated_at FROM memories WHERE bank = ? AND embedding IS NOT NULL AND ${active()} ORDER BY updated_at DESC LIMIT 3000`)
        .all(b, t);
    const vectors = bankVectors(b);
    const dead = new Set();
    tx(() => {
        for (let i = 0; i < rows.length; i++) {
            if (dead.has(rows[i].id))
                continue;
            const vi = vectors.get(rows[i].id);
            if (!vi)
                continue;
            for (let j = i + 1; j < rows.length; j++) {
                if (dead.has(rows[j].id) || rows[j].kind !== rows[i].kind)
                    continue;
                const vj = vectors.get(rows[j].id);
                if (!vj || dot(vi, vj) < NEAR_DUP_COSINE)
                    continue;
                // rows are newest-first, so i is the survivor
                db.prepare("UPDATE memories SET superseded_by = ? WHERE id = ?").run(rows[i].id, rows[j].id);
                db.prepare("UPDATE memories SET hits = hits + ?, tags = ? WHERE id = ?").run(rows[j].hits, mergeTags(rows[i].tags, rows[j].tags.split(",")), rows[i].id);
                dead.add(rows[j].id);
                report.deduped++;
            }
        }
    });
    invalidate(b);
    const old = t - 14 * DAY;
    report.pruned_cache += Number(db.prepare("DELETE FROM blobs WHERE created_at < ?").run(old).changes);
    report.pruned_cache += Number(db.prepare("DELETE FROM file_snaps WHERE created_at < ?").run(old).changes);
    report.pruned_cache += Number(db.prepare("DELETE FROM file_seen WHERE seen_at < ?").run(t - 7 * DAY).changes);
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES ('optimize'); PRAGMA optimize;");
    return report;
}
