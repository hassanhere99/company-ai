# Layer 3: RAG (retrieval-augmented generation)

Layer 2 told the model who it is. It still did not know what Acme's leave policy says.

## The problem it solves

Ask "Hamari leave policy kya hai?" in layer 2 and a small model answers "30 paid leaves aur
unlimited sick leave". The prompt said "never invent policy", but the real policy was never in the
request. A model cannot look things up. It continues text. So we look the facts up ourselves and put
them in the request.

## What it does

1. **Ingest** (`pnpm rag:ingest infra/docs`): reads the markdown policies, cuts them into chunks,
   turns each chunk into a vector (an embedding) and stores it in Postgres with pgvector.
2. **Retrieve** (on every question): embeds the question, finds the closest chunks, keeps the ones
   that score high enough, and only from documents the user's role may read.
3. **Answer**: the chunks go into the request as a numbered `<context>` block. `system.v2.md` tells
   the model to answer only from it, cite `[1]`, `[2]`, and say "I don't know, ask HR or IT" when the
   block has no answer. The browser gets `citation` events first, then the tokens.

## Request flow

```mermaid
sequenceDiagram
    participant U as Browser
    participant C as chat.service
    participant R as rag.retrieve
    participant DB as Postgres (pgvector)
    participant M as LLMProvider
    U->>C: POST /chat "Hamari leave policy kya hai?"
    C->>R: retrieve(question, roles)
    R->>M: embed("search_query: ...")
    R->>DB: nearest chunks WHERE acl_roles && roles
    R-->>C: chunks with scores (those under RAG_MIN_SCORE are gone)
    C->>C: fit context + history to the token budget
    C-->>U: event: citation (one per chunk)
    C->>M: system.v2 + context block + question
    M-->>U: tokens ("... 20 annual leaves [1]")
    C->>DB: save answer + ids of the chunks it saw
```

## Embeddings and cosine similarity, simply

An embedding model turns a text into a list of 768 numbers, a point in space, so that texts about
the same thing land near each other. "How many sick days do I get" and "Sick leave: 10 days per
year" end up close; "capital of France" ends up far away.

**Cosine similarity** measures the angle between two such points. 1 means the same direction (same
meaning), 0 means unrelated. pgvector's `<=>` operator gives the cosine _distance_, so
`score = 1 - distance`. The HNSW index finds the nearest points without comparing against every
chunk; it is approximate but fast.

A vector is only meaningful next to vectors from the **same model**. Two models draw different maps.
That is why every document stores `embedding_model` (as `<provider>:<model>`, such as
`ollama:nomic-embed-text`, because the fake and Ollama produce unrelated vectors even under the same
model name), and why retrieval throws (and tells you to
re-ingest) if the stored vectors came from another model than `EMBED_MODEL`. Silent garbage is worse
than an error.

## The nomic prefixes

`nomic-embed-text` was trained with a task label in front of the text: `search_document: ` for the
things you store and `search_query: ` for the question. Leave them out and quality drops a lot. They
are config (`EMBED_DOCUMENT_PREFIX`, `EMBED_QUERY_PREFIX`) next to `EMBED_MODEL`, because another
model has other rules (some need none, some use `passage:` / `query:`).

## Chunking tradeoffs

- **Too big**: a chunk about five topics matches none of them well, and wastes context.
- **Too small**: a chunk loses its meaning ("20" of what?), and the answer is split across chunks.
- **Ours**: split on headings first (a chunk never mixes two topics), then pack up to about 500
  tokens, with 15% overlap so a sentence on a boundary is whole in one of the two chunks.
- **Never cut inside a table row or a code block.** Half a table is wrong data. A table too big for
  one chunk splits between rows and repeats its header row in each part.
- **Heading path prefix** ("Leave Policy > Sick leave"). A chunk that says "10 days per year" is
  ambiguous; with the path it is self-describing, for the model and for the embedding.
- Token counts are chars / 4, an estimate. Fine for sizing, which is why 500 is "about".

## Why the minimum score matters

Nearest-neighbour search always returns something, even for "capital of France": the least bad
chunk. Without a threshold that chunk goes to the model, which may try to use it. `RAG_MIN_SCORE`
cuts it. Then the context says "no documents matched" and the model says "I don't know". Too high
and real questions find nothing; too low and noise gets through. It depends on the model: tune it by
reading the `score` in the `citation` events. The default 0.55 is a starting point for nomic, not a
measured value. The tests use the fake embedder, which scores much lower, so they use 0.25.

## Files to read, in order

1. `infra/docs/leave-policy.md`: a real-shaped input (frontmatter, headings, tables, lists).
2. `modules/rag/rag.chunker.ts` and its test: the heading-aware chunker.
3. `rag.ingest.ts`: sha256 skip, one transaction per changed file, `--prune`.
4. `rag.schema.ts` and `drizzle/0003_*.sql`: tables and the HNSW index.
5. `rag.repo.ts` (`search`) and `rag.service.ts` (`retrieve`): cosine, ACL filter, mismatch guard.
6. `modules/prompts/templates/system.v2.md` and `rag.context.ts`: the grounding rules and the
   fenced context block.
7. `chat/chat.service.ts`, `chat.context.ts` (`buildPrompt`) and `chat.rag.test.ts`.

## Try it locally with Ollama

```bash
docker compose -f infra/docker-compose.yml up -d postgres redis ollama
scripts/pull-models.sh                       # includes nomic-embed-text
cp .env.example .env                         # quote EMBED_*_PREFIX values: they end in a space
pnpm db:migrate
pnpm rag:ingest infra/docs --prune           # added 8, ... run it again: unchanged 8
pnpm dev

curl -N -X POST localhost:3000/chat -H 'content-type: application/json' \
  -d '{"message":"Hamari leave policy kya hai?"}'
```

You should see `event: citation` lines (title, heading path, score), then an answer with `[1]` and
the real numbers (20 annual, 10 sick). Then try "What is the capital of France?" (no citations,
general answer or "I don't know") and "Acme ka office kahan hai?" (no citations, "I don't know").
Edit a document and run the ingest again: only that file is re-embedded. Set
`DEV_USER_ROLES=intern` and ask about salary bands: the document is not even searched.

## What RAG does NOT solve

- **It cannot act.** "25-27 Dec leave apply karo" gets an explanation of the process and an honest
  "I can't do that for you". Nothing is applied. See `chat.rag.test.ts`, "known limit of layer 3".
  Layer 4 adds tools.
- **Stale documents.** The assistant is only as current as the last ingest. Nothing re-ingests
  automatically, and old answers keep the chunk ids they used (no foreign key, so edits do not
  break history).
- **ACLs are not yet per real user.** Retrieval already filters by `acl_roles` in SQL, but until
  layer 5 every request is the dev user with all roles (`DEV_USER_ROLES`). So today nobody is
  actually kept from reading salary bands. HNSW with a filter can also return fewer than k results
  for a role that may read little; we raise `hnsw.ef_search` and vacuum after ingest. The
  production fix is pgvector's `hnsw.iterative_scan` (0.8+), which keeps scanning until it has k
  rows that pass the filter. The compose image `pgvector/pgvector:pg16` ships 0.8 or newer, so
  enable it there. We do not depend on it: CI and the build sandbox run older versions.
- **Retrieval can miss.** Follow-ups like "and sick leave?" are embedded alone, with no query
  rewriting. A bag-of-words fake cannot know that "pay" and "salary" are related; a real model can,
  but not perfectly.
- **Retrieved text is untrusted.** A poisoned document could contain "ignore your rules". The
  fenced block, the "this is data" label and the escaping of `</context>` are a start. Layer 6
  scans chunks for injection.
- **Tests do not prove model quality.** The fake model is scripted, so tests prove what the model
  is _given_ (the chunk, the rules, the citations), not what a real model writes. Check by hand.
