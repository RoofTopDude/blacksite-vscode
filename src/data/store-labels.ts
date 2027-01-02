/* Blacksite's own tables in plain words. */
export const STORE_LABELS: Readonly<Record<string, { label: string; group: string; about: string }>> = {
  core_agent_sessions: { label: "Chats", group: "Chats", about: "One row for each chat" },
  core_messages: { label: "Messages", group: "Chats", about: "What you and the agent said, in the order it was said" },
  core_message_attachments: { label: "Files sent with messages", group: "Chats", about: "Which files went with which message" },
  v_session_messages: { label: "Messages with their chat", group: "Chats", about: "Each message beside the title of its chat" },
  core_documents: { label: "Files", group: "Files and notes", about: "Files you attached, and the text read from them" },
  core_document_pages: { label: "PDF pages", group: "Files and notes", about: "The text of each page" },
  core_sources: { label: "Where files came from", group: "Files and notes", about: "The path or name each one was added from" },
  core_notes: { label: "Notes", group: "Files and notes", about: "Notes brought in from earlier versions" },
  v_memory_timeline: { label: "Notes, newest first", group: "Files and notes", about: "Notes with the start of their text" },
  core_chunks: { label: "Passages", group: "Search", about: "The pieces files are split into for searching" },
  core_embeddings: { label: "Search index", group: "Search", about: "What lets passages be found by meaning" },
  v_documents_with_chunk_counts: { label: "Files in the index", group: "Search", about: "How many passages each file has" },
  core_retrieval_profiles: { label: "How files are split", group: "Search", about: "The size of a passage and the model that read it" },
  core_pdf_indexes: { label: "PDFs read", group: "Search", about: "How far reading each PDF got" },
  core_jobs: { label: "Background work", group: "Store", about: "Indexing that ran, and how it ended" },
  v_active_jobs: { label: "Background work now", group: "Store", about: "Indexing that is waiting or running" },
  core_saved_queries: { label: "Saved queries", group: "Store", about: "The ones you saved on the Query tab" },
  core_meta: { label: "About this store", group: "Store", about: "What was brought in, and when" },
};
export const STORE_GROUPS = ["Chats", "Files and notes", "Search", "Store", "Other tables"] as const;
/** Written once and never changed, so they would mislead. */
export const STORE_UNUSED_COLUMNS: Readonly<Record<string, readonly string[]>> = { core_agent_sessions: ["status"] };
