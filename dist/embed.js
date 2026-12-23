import { config } from "./config.js";
let extractor = null;
let loading = null;
let failure = null;
const MAX_EMBED_CHARS = 1500;
export function embedderStatus() {
    if (!config.embeddings)
        return "off (keyword search only)";
    if (failure)
        return `unavailable (${failure}); using keyword search only`;
    if (extractor)
        return `ready (${config.embedModel})`;
    if (loading)
        return "loading";
    return "idle (loads on first use)";
}
export function loadEmbedder() {
    if (!config.embeddings || failure)
        return Promise.resolve(null);
    if (extractor)
        return Promise.resolve(extractor);
    if (!loading) {
        loading = (async () => {
            try {
                const mod = await import("@huggingface/transformers");
                mod.env.cacheDir = config.modelDir;
                mod.env.allowLocalModels = true;
                const pipe = await mod.pipeline("feature-extraction", config.embedModel, { dtype: "q8" });
                extractor = pipe;
                return extractor;
            }
            catch (err) {
                failure = err instanceof Error ? err.message.split("\n")[0] : String(err);
                return null;
            }
        })();
    }
    return loading;
}
function withTimeout(p, ms) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), ms);
        p.then((v) => {
            clearTimeout(timer);
            resolve(v);
        }, () => {
            clearTimeout(timer);
            resolve(null);
        });
    });
}
/**
 * Returns normalized vectors, or null when the model is off, failed, or still loading
 * after timeoutMs (loading keeps going in the background).
 */
export async function embed(texts, timeoutMs = config.embedTimeoutMs) {
    if (texts.length === 0)
        return [];
    const ex = await withTimeout(loadEmbedder(), timeoutMs);
    if (!ex)
        return null;
    const out = await ex(texts.map((t) => t.slice(0, MAX_EMBED_CHARS)), { pooling: "mean", normalize: true });
    const dim = out.dims[out.dims.length - 1];
    return texts.map((_, i) => out.data.slice(i * dim, (i + 1) * dim));
}
export function dot(a, b) {
    let s = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++)
        s += a[i] * b[i];
    return s;
}
export function toBlob(v) {
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}
export function fromBlob(b) {
    const copy = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    return new Float32Array(copy);
}
