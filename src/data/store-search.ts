/* Finds passages of the files the user attached: by meaning when the index can be compared with the
   question, and by the words in them when it cannot. */
import type { DatabaseManager } from "./database-manager.js";
import type { SearchAnswer, SearchHit } from "./data-page-protocol.js";
import type { VectorProvider } from "./vector-provider.js";

interface PassageRow extends Record<string, unknown> {
  id: string; content: string; metadata: string | null; title: string | null; uri: string | null; at: string | null;
}

const PASSAGE = `SELECT c.id, c.content, c.metadata, d.title, s.uri, d.created_at AS at
  FROM core_chunks c LEFT JOIN core_documents d ON d.id = c.document_id LEFT JOIN core_sources s ON s.id = d.source_id`;
const SHOWN = 700;

function hitOf(row: PassageRow, score?: number): SearchHit {
  const page = ((): number | undefined => { try { return (JSON.parse(row.metadata ?? "{}") as { startPage?: number }).startPage; } catch { return undefined; } })();
  const text = row.content.trim();
  return {
    id: row.id, title: row.title ?? "Untitled", text: text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text,
    ...(page ? { page } : {}), ...(row.uri ? { file: row.uri } : {}), ...(row.at ? { at: row.at } : {}), ...(score === undefined ? {} : { score }),
  };
}

function byWords(db: DatabaseManager, text: string, limit: number): SearchHit[] {
  const words = [...new Set(text.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 12);
  const like = words.map(() => "c.content LIKE ? ESCAPE '\\'").join(" AND ");
  const rows = db.all<PassageRow>(`${PASSAGE} WHERE ${like} ORDER BY d.created_at DESC, c.ordinal LIMIT ?`, [...words.map((word) => `%${word.replace(/[\\%_]/g, "\\$&")}%`), limit]);
  return rows.map((row) => hitOf(row));
}

export async function searchStore(db: DatabaseManager, vectors: VectorProvider, embed: (text: string) => Promise<number[]>, text: string, limit = 20, collection?: string): Promise<SearchAnswer> {
  const stats = await vectors.stats();
  if (!stats.total) return { hits: byWords(db, text, limit), by: "words", note: "Nothing is indexed by meaning yet." };
  const question = await embed(text).catch(() => [] as number[]);
  const comparable = question.length > 0 && db.get("SELECT 1 FROM core_embeddings WHERE dims = ? LIMIT 1", [question.length]) !== undefined;
  if (!comparable) {
    const built = stats.collections.map((entry) => entry.model).find(Boolean);
    return { hits: byWords(db, text, limit), by: "words", note: `The index was made with ${built ?? "another model"}, which is not the embedding model set now. Choose it again in settings to search by meaning.` };
  }
  const found = (await vectors.search(question, { topK: limit, ...(collection ? { collection } : {}) })).filter((hit) => hit.score > 0);
  const passages = new Map<string, PassageRow>();
  const ids = found.flatMap((hit) => hit.chunkId ? [hit.chunkId] : []);
  if (ids.length) for (const row of db.all<PassageRow>(`${PASSAGE} WHERE c.id IN (${ids.map(() => "?").join(", ")})`, ids)) passages.set(row.id, row);
  return {
    by: "meaning",
    hits: found.map((hit) => {
      const row = hit.chunkId ? passages.get(hit.chunkId) : undefined;
      if (row) return hitOf(row, hit.score);
      const { title, text: kept, preview, content } = hit.payload as Record<string, unknown>;
      return { id: hit.id, title: typeof title === "string" ? title : hit.collection, text: [kept, preview, content].find((entry) => typeof entry === "string") as string | undefined ?? "", score: hit.score };
    }),
  };
}
