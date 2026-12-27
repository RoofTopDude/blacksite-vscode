import type { BedrockCredentials } from "@blacksite-agent/llm";
import { invokeBedrockEmbedding } from "./bedrock-embedding.js";
import { buildGeminiEmbeddingBody, defaultEmbeddingForProvider, voyageSupportsOutputDimension, type EmbeddingModelSpec, type EmbeddingPurpose } from "./embedding-models.js";

// ── Types ──────────────────────────────────────────────────────────────────────

// Local alias to avoid circular import with agent-session.ts
type EmbedProvider = "anthropic" | "openrouter" | "openai" | "bedrock" | "gemini" | "voyage";
/** Chat providers that have no embeddings. They use an OpenAI or OpenRouter key instead. */
const WITHOUT_EMBEDDINGS: ReadonlySet<string> = new Set(["anthropic"]);

// ── Constants ──────────────────────────────────────────────────────────────────

const SPARSE_DIMS = 512;   // fallback sparse vector dimensions
const CACHE_MAX   = 2_000;

/**
 * FNV-1a hash of the full text, paired with its length. A prefix like `text.slice(0, 256)`
 * would collide for any two texts that share the same first 256 characters — common for code
 * sharing a license header or import block — silently handing back the wrong cached vector for
 * semantically different text. Hashing the whole string avoids that while keeping the key short.
 */
function cacheKey(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

// Re-export the model catalog surface from the pure, dependency-free module so
// existing host-side importers keep working while the webview imports it directly.
export type { EmbeddingModelSpec } from "./embedding-models.js";
export {
  DEFAULT_EMBEDDING_SPEC, EMBEDDING_MODELS, embeddingModelsForProvider,
  defaultEmbeddingForProvider,
} from "./embedding-models.js";

// ── EmbeddingService ───────────────────────────────────────────────────────────

/**
 * Generates embeddings for text using either an API endpoint or a local sparse
 * bag-of-words fallback. The fallback requires no network calls and still
 * produces reasonable cosine-similarity search results for code content.
 */
export class EmbeddingService {
  private readonly cache = new Map<string, number[]>();

  private readonly model: string;
  private readonly dims: number;

  constructor(
    private readonly provider: EmbedProvider,
    private readonly getKey: (p: string) => Promise<string | undefined>,
    private readonly baseUrl?: string,
    spec?: Partial<EmbeddingModelSpec>,
    private readonly getBedrockConfig?: () => Promise<BedrockCredentials | undefined>,
  ) {
    // Defaults are provider-aware; a provider without embeddings gets OpenAI's.
    const def = defaultEmbeddingForProvider(WITHOUT_EMBEDDINGS.has(provider) ? "openai" : provider);
    this.model = spec?.model?.trim() || def.model;
    this.dims  = spec?.dims && spec.dims > 0 ? spec.dims : def.dims;
  }

  /** The model id this service embeds with. */
  get modelId(): string { return this.model; }

  /** The output dimensionality this service produces (API path). */
  get dimensions(): number { return this.dims; }

  async embed(text: string, purpose?: EmbeddingPurpose): Promise<number[]> {
    const key = `${purpose ?? ""}:${cacheKey(text)}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    let vec: number[];
    try {
      vec = await this._apiEmbed(text, purpose);
    } catch {
      vec = sparseEmbed(text);
    }

    if (this.cache.size >= CACHE_MAX) {
      const first = this.cache.keys().next().value;
      if (first !== undefined) this.cache.delete(first);
    }
    this.cache.set(key, vec);
    return vec;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((t) => this.embed(t)));
  }

  get isApiAvailable(): boolean {
    // Optimistic — real check happens at embed time
    return !WITHOUT_EMBEDDINGS.has(this.provider);
  }

  private async _apiEmbed(text: string, purpose?: EmbeddingPurpose): Promise<number[]> {
    // Bedrock uses SigV4-signed InvokeModel with AWS credentials, not a bearer key.
    if (this.provider === "bedrock") {
      const creds = await this.getBedrockConfig?.();
      if (!creds) throw new Error("no Bedrock credentials available");
      return invokeBedrockEmbedding(creds, this.model, text, this.dims);
    }

    // The key goes in a header and never in the address, which proxies and logs keep.
    if (this.provider === "gemini") {
      const apiKey = await this.getKey("gemini");
      if (!apiKey) throw new Error("no Gemini API key available");
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:embedContent`, {
        method: "POST",
        headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
        body: JSON.stringify(buildGeminiEmbeddingBody(this.model, text, this.dims, purpose)),
      });
      if (!res.ok) throw new Error(`embedding ${res.status}: ${(await res.text().catch(() => "")).slice(0, 120)}`);
      const data = await res.json() as { embedding?: { values?: number[] } };
      const emb = data.embedding?.values;
      if (!emb?.length) throw new Error("empty embedding response");
      return emb;
    }

    // Voyage AI — Anthropic's recommended embeddings partner. Distinct wire shape from the
    // OpenAI-compatible path below: `input` is an array (even for one string), and most models
    // have a fixed output size — `output_dimension` is only accepted by voyage-3-large /
    // voyage-code-3, so it's omitted for the rest rather than sent and rejected.
    if (this.provider === "voyage") {
      const apiKey = await this.getKey("voyage");
      if (!apiKey) throw new Error("no Voyage AI API key available");
      const body: Record<string, unknown> = { model: this.model, input: [text.slice(0, 8_000)] };
      if (voyageSupportsOutputDimension(this.model)) body["output_dimension"] = this.dims;
      const res = await fetch("https://api.voyageai.com/v1/embeddings", {
        method: "POST",
        headers: { "Authorization": `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const text2 = await res.text().catch(() => "");
        throw new Error(`embedding ${res.status}: ${text2.slice(0, 120)}`);
      }
      const data = await res.json() as { data?: Array<{ embedding?: number[] }> };
      const emb = data.data?.[0]?.embedding;
      if (!emb?.length) throw new Error("empty embedding response");
      return emb;
    }

    let apiKey: string | undefined;
    let url: string;

    if (this.provider === "openai") {
      apiKey = await this.getKey("openai");
      url = this.baseUrl ?? "https://api.openai.com/v1/embeddings";
    } else if (this.provider === "openrouter") {
      apiKey = await this.getKey("openrouter");
      url = "https://openrouter.ai/api/v1/embeddings";
    } else {
      // One of WITHOUT_EMBEDDINGS — try openai key first, then openrouter
      const openaiKey = await this.getKey("openai");
      const openrouterKey = await this.getKey("openrouter");
      if (openaiKey) {
        apiKey = openaiKey;
        url = "https://api.openai.com/v1/embeddings";
      } else if (openrouterKey) {
        apiKey = openrouterKey;
        url = "https://openrouter.ai/api/v1/embeddings";
      } else {
        url = "";
      }
    }

    if (!apiKey || !url) throw new Error("no embedding API key available");

    const res = await fetch(url, {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: this.model, input: text.slice(0, 8_000), dimensions: this.dims }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`embedding ${res.status}: ${body.slice(0, 120)}`);
    }
    const data = await res.json() as { data?: Array<{ embedding?: number[] }> };
    const emb = data.data?.[0]?.embedding;
    if (!emb?.length) throw new Error("empty embedding response");
    return emb;
  }
}

// ── Sparse bag-of-words fallback ───────────────────────────────────────────────
// Produces a TF-weighted, L2-normalised sparse vector for BM25-like similarity.
// No network calls required. Works reasonably well for code-related content.

export function sparseEmbed(text: string): number[] {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_./-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  const vec = new Float32Array(SPARSE_DIMS);
  const counts = new Map<number, number>();
  for (const tok of tokens) {
    const dim = fnv32(tok) % SPARSE_DIMS;
    counts.set(dim, (counts.get(dim) ?? 0) + 1);
  }
  const total = tokens.length || 1;
  for (const [dim, count] of counts) {
    vec[dim] = (1 + Math.log(count)) / Math.sqrt(total);
  }

  // L2 normalise
  let norm = 0;
  for (const x of vec) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return Array.from(vec).map((x) => x / norm);
}

function fnv32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h;
}
