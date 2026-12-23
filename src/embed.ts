import { config } from "./config.js";

type Extractor = (
  texts: string[],
  options: { pooling: "mean"; normalize: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>;

let extractor: Extractor | null = null;
let loading: Promise<Extractor | null> | null = null;
let failure: string | null = null;

const MAX_EMBED_CHARS = 1500;

export function embedderStatus(): string {
  if (!config.embeddings) return "off (keyword search only)";
  if (failure) return `unavailable (${failure}); using keyword search only`;
  if (extractor) return `ready (${config.embedModel})`;
  if (loading) return "loading";
  return "idle (loads on first use)";
}

export function loadEmbedder(): Promise<Extractor | null> {
  if (!config.embeddings || failure) return Promise.resolve(null);
  if (extractor) return Promise.resolve(extractor);
  if (!loading) {
    loading = (async () => {
      try {
        const mod: any = await import("@huggingface/transformers");
        mod.env.cacheDir = config.modelDir;
        mod.env.allowLocalModels = true;
        const pipe = await mod.pipeline("feature-extraction", config.embedModel, { dtype: "q8" });
        extractor = pipe as Extractor;
        return extractor;
      } catch (err) {
        failure = err instanceof Error ? err.message.split("\n")[0] : String(err);
        return null;
      }
    })();
  }
  return loading;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/**
 * Returns normalized vectors, or null when the model is off, failed, or still loading
 * after timeoutMs (loading keeps going in the background).
 */
export async function embed(texts: string[], timeoutMs = config.embedTimeoutMs): Promise<Float32Array[] | null> {
  if (texts.length === 0) return [];
  const ex = await withTimeout(loadEmbedder(), timeoutMs);
  if (!ex) return null;
  const out = await ex(
    texts.map((t) => t.slice(0, MAX_EMBED_CHARS)),
    { pooling: "mean", normalize: true },
  );
  const dim = out.dims[out.dims.length - 1];
  return texts.map((_, i) => out.data.slice(i * dim, (i + 1) * dim));
}

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

export function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

export function fromBlob(b: Uint8Array): Float32Array {
  const copy = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  return new Float32Array(copy);
}
