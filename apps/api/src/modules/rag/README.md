# rag

Retrieval-augmented generation: policy documents in, relevant passages out.

- **Public API** (`index.ts`): `createRagService({ db, llm, config, scanChunk? })` with
  - `ingest(dir, { prune?, force? }) -> { added, updated, unchanged, pruned, chunks, quarantined, quarantinedChunks, failed }`
  - `retrieve(query, { roles, k?, minScore? }) -> RetrievedChunk[]` (best first)
  - `generation()`: the knowledge base's version number (layer 7). `embedQuery(text)` and `embeddingIdentity`, so a cache can embed a question once and pass it back as `retrieve(..., { queryEmbedding })`
  - `describeChunks(ids) -> ChunkDescription[]`: title, source path and heading of chunks, in the order asked, skipping ids that no longer exist (layer 8: the admin trace names an answer's sources)
  - `formatContextBlock(chunks)`: the fenced `<context>` block chat puts before the question
  - errors `EmbeddingModelMismatchError`, `EmbeddingShapeError`, `DocumentFormatError`.
- **Ingest** (`pnpm rag:ingest <dir> [--prune] [--force]`, entry `src/ingest-cli.ts`): every `*.md` needs
  frontmatter `title` and `acl_roles`. Unchanged files (same sha256 and same embedding identity) are
  skipped. A changed file gets its chunks replaced in ONE transaction. `--prune` deletes documents
  whose file is gone; an empty folder is refused. Exits 1 if any file failed.
- **Chunker** (`rag.chunker.ts`, pure): split on headings, then pack paragraphs, lists, tables and
  code up to `RAG_CHUNK_TOKENS` (500, estimated) with `RAG_CHUNK_OVERLAP` (15%) carried into the
  next chunk of the same section. Never cuts a table row or a code block (big tables split between
  rows and repeat the header). Every chunk starts with its heading path, `Leave Policy > Sick leave`.
- **Quarantine** (layer 6): `scanChunk(content) -> { quarantine, reason }` is injected by `app.ts` (rag
  does not know what an injection looks like). A chunk that comes back `quarantine: true` is STORED
  (`chunks.quarantined`, `quarantine_reason`) so a human can review it, and the ingest summary lists it,
  but `retrieve` never returns it. Editing the document and re-ingesting releases it. `--force`
  re-embeds and re-scans unchanged documents (after the rules change, or for documents ingested before
  scanning existed).
- **Embeddings** (`rag.embedder.ts`): `EMBED_DOCUMENT_PREFIX` / `EMBED_QUERY_PREFIX` are added to
  texts (nomic-embed-text needs `search_document: ` / `search_query: `). Vectors must be 768 wide.
- **Retrieve**: pgvector cosine top-k over an HNSW index, role filter (`acl_roles && roles`) in the
  same SQL statement, then drop scores under `RAG_MIN_SCORE`. If any stored document was embedded
  with another embedding than the configured `<LLM_PROVIDER>:<EMBED_MODEL>` (e.g. `fake:` vs
  `ollama:nomic-embed-text`), it throws `EmbeddingModelMismatchError` instead of
  comparing vectors from different models.
- **Generation** (`kb_state`, one row): goes up by one, inside the same transaction, on every ingest that
  adds, changes (`--force` too) or prunes a document, and on nothing else. It never goes down. Caches of
  answers put it in their key, so re-ingesting invalidates them by construction, with no flush to forget.
- **Config**: `EMBED_MODEL`, `EMBED_*_PREFIX`, `OLLAMA_EMBED_NUM_CTX`, `RAG_EMBED_BATCH_SIZE`,
  `RAG_TOP_K`, `RAG_MIN_SCORE`, `RAG_CHUNK_TOKENS`, `RAG_CHUNK_OVERLAP`.
- **Depends on**: `llm` (embed), `core`, `@company-ai/contracts` (roles). **Owns tables**:
  `kb_state(id, generation)`,
  `documents(id, source_path, title, acl_roles, sha256, embedding_model, ...)`,
  `chunks(id, document_id, ord, heading_path, content, embedding vector(768), quarantined, quarantine_reason)` with an HNSW
  `vector_cosine_ops` index. Only `rag.repo.ts` queries them.
- **Test**: `pnpm test apps/api/src/modules/rag` (real Postgres, `FakeProvider` embeddings).
