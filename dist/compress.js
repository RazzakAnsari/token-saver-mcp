import { db, now, recordSaving } from "./db.js";
import { guessLanguage, outline } from "./outline.js";
import { estimateTokens, shortId, splitSentences, tokenSet, tokenize, truncateToTokens } from "./text.js";
function detectMode(text) {
    const trimmed = text.trim();
    if (/^[[{]/.test(trimmed)) {
        try {
            JSON.parse(trimmed);
            return "json";
        }
        catch {
            /* not json */
        }
    }
    const lines = text.split(/\r?\n/);
    const logish = lines.filter((l) => /^\s*(\[?\d{4}-\d{2}-\d{2}|\[?\d{2}:\d{2}:\d{2}|(INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\b|\s+at\s+\S+\s*\(|npm (ERR|WARN))/i.test(l)).length;
    if (lines.length > 5 && logish / lines.length > 0.2)
        return "log";
    const codeish = lines.filter((l) => /[{};]\s*$|^\s*(import|export|def|class|function|const|let|var|return|if|for)\b/.test(l)).length;
    if (lines.length > 3 && codeish / lines.length > 0.3)
        return "code";
    if (lines.length > 20 && new Set(lines).size / lines.length < 0.6)
        return "log";
    return "prose";
}
const IMPORTANT_LINE = /error|fail|exception|traceback|panic|fatal|warn|denied|refused|cannot|unable|not found|undefined|timeout|exit code [1-9]/i;
function compressLog(text, maxTokens) {
    const lines = text.split(/\r?\n/);
    const signature = (l) => l
        .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.,]+Z?/g, "<ts>")
        .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
        .replace(/\b[0-9a-f]{8,}\b/gi, "<id>")
        .replace(/\d+/g, "#")
        .trim();
    const groups = [];
    const bySig = new Map();
    lines.forEach((line, idx) => {
        if (!line.trim())
            return;
        const sig = signature(line);
        const g = bySig.get(sig);
        if (g !== undefined)
            groups[g].count++;
        else {
            bySig.set(sig, groups.length);
            groups.push({ line, idx, count: 1 });
        }
    });
    const keep = new Set();
    const head = 8;
    const tail = 15;
    groups.forEach((g, i) => {
        if (i < head || i >= groups.length - tail)
            keep.add(i);
        if (IMPORTANT_LINE.test(g.line)) {
            for (let k = Math.max(0, i - 1); k <= Math.min(groups.length - 1, i + 2); k++)
                keep.add(k);
        }
    });
    const out = [];
    let skipped = 0;
    groups.forEach((g, i) => {
        if (!keep.has(i)) {
            skipped++;
            return;
        }
        if (skipped) {
            out.push(`… ${skipped} distinct lines omitted …`);
            skipped = 0;
        }
        out.push(g.count > 1 ? `${g.line}  (×${g.count})` : g.line);
    });
    if (skipped)
        out.push(`… ${skipped} distinct lines omitted …`);
    const header = `[log: ${lines.length} lines → ${groups.length} distinct]`;
    return fitLines([header, ...out], maxTokens);
}
function compressCode(text, maxTokens) {
    const stripped = text
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split(/\r?\n/)
        .filter((l) => l.trim() && !/^\s*(\/\/|#(?!!)|--)/.test(l))
        .map((l) => l.replace(/\s+$/, ""))
        .join("\n");
    if (estimateTokens(stripped) <= maxTokens)
        return stripped;
    const entries = outline(text, guessLanguage(text));
    const header = `[code outline: ${text.split(/\r?\n/).length} lines; bodies omitted]`;
    return fitLines([header, ...entries], maxTokens);
}
function shrinkJson(value, depth) {
    if (typeof value === "string")
        return value.length > 160 ? value.slice(0, 160) + `…(+${value.length - 160} chars)` : value;
    if (Array.isArray(value)) {
        if (depth >= 6)
            return `[array(${value.length})]`;
        const head = value.slice(0, 3).map((v) => shrinkJson(v, depth + 1));
        return value.length > 3 ? [...head, `…(${value.length - 3} more)`] : head;
    }
    if (value && typeof value === "object") {
        if (depth >= 6)
            return `{object(${Object.keys(value).length} keys)}`;
        const out = {};
        const entries = Object.entries(value);
        for (const [k, v] of entries.slice(0, 40)) {
            if (v === null || v === "" || (Array.isArray(v) && v.length === 0))
                continue;
            out[k] = shrinkJson(v, depth + 1);
        }
        if (entries.length > 40)
            out["…"] = `${entries.length - 40} more keys`;
        return out;
    }
    return value;
}
function compressJson(text, maxTokens) {
    const shrunk = JSON.stringify(shrinkJson(JSON.parse(text), 0));
    return truncateToTokens(shrunk, maxTokens);
}
function compressProse(text, maxTokens, query) {
    const sentences = splitSentences(text);
    if (sentences.length <= 2)
        return truncateToTokens(text, maxTokens);
    const freq = new Map();
    for (const w of tokenize(text))
        freq.set(w, (freq.get(w) ?? 0) + 1);
    const q = query ? tokenSet(query) : new Set();
    const scored = sentences.map((s, i) => {
        const words = tokenize(s);
        if (words.length === 0)
            return { i, s, score: 0 };
        let tf = 0;
        let qHits = 0;
        for (const w of words) {
            tf += Math.log1p(freq.get(w) ?? 0);
            if (q.has(w))
                qHits++;
        }
        const position = i === 0 ? 0.5 : i < 3 ? 0.2 : 0;
        const score = tf / Math.sqrt(words.length) + qHits * 1.5 + position;
        return { i, s, score };
    });
    const chosen = new Set();
    let used = 0;
    for (const c of [...scored].sort((a, b) => b.score - a.score)) {
        const cost = estimateTokens(c.s) + 1;
        if (used + cost > maxTokens)
            continue;
        chosen.add(c.i);
        used += cost;
    }
    return scored
        .filter((c) => chosen.has(c.i))
        .map((c) => c.s)
        .join(" ");
}
function fitLines(lines, maxTokens) {
    const out = [];
    let used = 0;
    for (const l of lines) {
        const cost = estimateTokens(l) + 1;
        if (used + cost > maxTokens) {
            out.push(`… ${lines.length - out.length} more lines (use expand_ref) …`);
            break;
        }
        out.push(l);
        used += cost;
    }
    return out.join("\n");
}
export function storeBlob(kind, content) {
    const ref = `r_${shortId(10)}`;
    db.prepare("INSERT INTO blobs(ref, kind, content, created_at) VALUES (?, ?, ?, ?)").run(ref, kind, content, now());
    return ref;
}
export function compress(text, mode = "auto", maxTokens = 400, query) {
    const resolved = mode === "auto" ? detectMode(text) : mode;
    const before = estimateTokens(text);
    let out;
    if (before <= maxTokens) {
        out = text;
    }
    else {
        switch (resolved) {
            case "log":
                out = compressLog(text, maxTokens);
                break;
            case "code":
                out = compressCode(text, maxTokens);
                break;
            case "json":
                out = compressJson(text, maxTokens);
                break;
            default:
                out = compressProse(text, maxTokens, query);
        }
    }
    const ref = storeBlob(resolved, text);
    const after = estimateTokens(out);
    recordSaving("compress_text", before, after);
    return { mode: resolved, text: out, ref, before, after };
}
export function expand(o) {
    const row = db.prepare("SELECT content FROM blobs WHERE ref = ?").get(o.ref);
    if (!row)
        throw new Error(`unknown or expired ref: ${o.ref}`);
    const lines = row.content.split(/\r?\n/);
    const maxTokens = o.max_tokens ?? 1500;
    if (o.grep) {
        let re;
        try {
            re = new RegExp(o.grep, "i");
        }
        catch {
            re = new RegExp(o.grep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        }
        const ctx = o.context ?? 2;
        const keep = new Set();
        lines.forEach((l, i) => {
            if (re.test(l))
                for (let k = Math.max(0, i - ctx); k <= Math.min(lines.length - 1, i + ctx); k++)
                    keep.add(k);
        });
        if (keep.size === 0)
            return `(no lines match /${o.grep}/ in ${lines.length} lines)`;
        const out = [];
        let prev = -2;
        for (const i of [...keep].sort((a, b) => a - b)) {
            if (i !== prev + 1)
                out.push("--");
            out.push(`${i + 1}| ${lines[i]}`);
            prev = i;
        }
        return fitLines(out, maxTokens);
    }
    const start = Math.max(1, o.start_line ?? 1);
    const end = Math.min(lines.length, o.end_line ?? lines.length);
    const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}| ${l}`);
    return fitLines([`[${o.ref}: lines ${start}-${end} of ${lines.length}]`, ...slice], maxTokens);
}
