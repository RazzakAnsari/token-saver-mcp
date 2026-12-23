import { createHash } from "node:crypto";
const STOPWORDS = new Set(("a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its " +
    "just me my no not of on or our she so than that the their them then there these they this to too us was we were what " +
    "when where which who why will with would you your about after all also any because before being both each few more most " +
    "other over same some such only own very up down out off again further once here hai hain ka ki ke ko se ye wo aur").split(" "));
export function tokenize(text) {
    const words = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    return words.filter((w) => w.length > 1 && !STOPWORDS.has(w));
}
export function tokenSet(text) {
    return new Set(tokenize(text));
}
export function jaccard(a, b) {
    if (a.size === 0 && b.size === 0)
        return 1;
    let inter = 0;
    for (const x of a)
        if (b.has(x))
            inter++;
    return inter / (a.size + b.size - inter);
}
/** Rough tokenizer-free estimate: ~4 chars/token for ASCII, ~2 for other scripts. */
export function estimateTokens(text) {
    let ascii = 0;
    let other = 0;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) < 128)
            ascii++;
        else
            other++;
    }
    return Math.ceil(ascii / 4 + other / 2);
}
export function normalizeForHash(text) {
    return text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}
export function sha1(text) {
    return createHash("sha1").update(text).digest("hex");
}
export function splitSentences(text) {
    return text
        .split(/(?<=[.!?\u0964\u06D4])\s+|\n+/u)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
}
export function splitParagraphs(text) {
    return text
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter(Boolean);
}
/** Greedily packs paragraphs (then sentences) into chunks of at most maxTokens. */
export function chunkText(text, maxTokens = 300) {
    if (estimateTokens(text) <= maxTokens)
        return [text];
    const units = [];
    for (const p of splitParagraphs(text)) {
        if (estimateTokens(p) <= maxTokens)
            units.push(p);
        else
            units.push(...splitSentences(p));
    }
    const chunks = [];
    let cur = "";
    for (const u of units) {
        const next = cur ? `${cur}\n\n${u}` : u;
        if (cur && estimateTokens(next) > maxTokens) {
            chunks.push(cur);
            cur = u;
        }
        else {
            cur = next;
        }
    }
    if (cur)
        chunks.push(cur);
    return chunks;
}
export function truncateToTokens(text, maxTokens) {
    if (estimateTokens(text) <= maxTokens)
        return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (estimateTokens(text.slice(0, mid)) <= maxTokens)
            lo = mid;
        else
            hi = mid - 1;
    }
    return text.slice(0, lo) + "…";
}
export function shortId(len = 8) {
    const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
    let out = "";
    for (let i = 0; i < len; i++)
        out += alphabet[Math.floor(Math.random() * alphabet.length)];
    return out;
}
