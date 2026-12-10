# Layer 1: the API call

Layer 0 built the ground. This layer puts the first AI on it: one HTTP endpoint that sends a
question to a model and streams the answer back.

## The problem it solves

Before this, you cannot talk to anything. After it, you can open a page, type a question and watch
the answer appear word by word, and every message is saved.

## What it does

- `POST /chat` takes `{ conversationId?, message }`. The message must be 1 to 4000 characters.
- It saves your message first, then asks the model, then saves the answer.
- The answer streams back as server-sent events (SSE): many `token` events, then one `done`
  (with the conversation id, message id and token counts) or one `error`.
- If you close the tab mid-answer, the model call is cancelled and the half answer is saved with
  `interrupted = true`. If the model dies mid-answer, the same thing happens and you get an `error`.
- `OllamaProvider` talks to a local model. `FakeProvider` returns scripted answers, which is what
  every automated test uses, so CI needs no GPU and no key. `LLM_PROVIDER=ollama|fake` picks one.
- Another user's conversation id gives a 404, the same as an id that does not exist, so nobody can
  find out which ids are real. There is no login yet (that is layer 5), so a tiny `identity`
  module treats every request as the user in `DEV_USER_ID`.
- `apps/web` is one HTML file and one small JS file. No framework, no build step.

## Request flow

```mermaid
sequenceDiagram
    participant B as Browser (apps/web)
    participant R as chat.routes
    participant S as chat.service
    participant DB as conversations (Postgres)
    participant M as LLMProvider (Ollama or Fake)
    B->>R: POST /chat {message}
    R->>R: validate body (400 if bad)
    R->>S: start(user, request, signal)
    S->>DB: create or load conversation (404 if not yours)
    S->>DB: save user message
    S->>M: chat(history + message, signal)
    R-->>B: headers + X-Conversation-Id
    loop each token
        M-->>S: text
        S-->>B: event: token
    end
    S->>DB: save assistant message
    S-->>B: event: done
    Note over B,M: If the browser leaves, signal aborts the model call and the partial answer is saved as interrupted.
```

## Files to read, in order

1. `packages/contracts/src/chat.ts`: the request body and every SSE event, as zod schemas.
2. `apps/api/src/modules/llm/llm.types.ts`: the `LLMProvider` interface. Everything else in `llm`
   implements it.
3. `llm/ollama.provider.ts`: how a streamed reply is read. The tricky part is that a network chunk
   can end in the middle of a JSON line, so the tail is kept until the next chunk arrives.
4. `llm/fake.provider.ts`: the scripted stand-in.
5. `modules/conversations/`: the two tables, `conversations.repo.ts` (all the SQL) and the ownership
   rule in `conversations.service.ts`.
6. `modules/chat/chat.service.ts`: the order of events (save, ask, save) and the abort handling.
7. `modules/chat/chat.routes.ts`, then `chat.routes.test.ts` for what is guaranteed.
8. `apps/api/src/app.ts`: where it is all wired together. `apps/web/chat.js`: reading SSE with
   `fetch` (`EventSource` cannot send a POST).

## Try it locally with Ollama

```bash
pnpm install
cp .env.example .env
docker compose -f infra/docker-compose.yml up -d postgres redis ollama
scripts/pull-models.sh             # or just: docker compose -f infra/docker-compose.yml exec ollama ollama pull qwen2.5:1.5b
pnpm db:migrate
pnpm dev                           # http://localhost:3000
```

Open http://localhost:3000 and ask something. Or from a terminal:

```bash
curl -N -X POST localhost:3000/chat -H 'content-type: application/json' \
  -d '{"message":"Tum kaun ho?"}'
```

No Ollama at hand? Set `LLM_PROVIDER=fake` in `.env`. You get scripted answers.
If Ollama is down or the model is missing, the stream ends with a short `error` event, and the API
log says exactly what to run (`docker compose ... up -d ollama` or `ollama pull <model>`).

## The problem it leaves

Ask "Tum kaun ho?" ("who are you?"). A model that knows nothing about Acme answers with something
generic like "Main ek AI language model hoon, mujhe kisi company ke baare mein jaankari nahi hai."

You can see why in a test: `chat.routes.test.ts`, "known limit of layer 1". It records exactly what
the model is given, and it is only `[{ role: 'user', content: 'Tum kaun ho?' }]`. No system
message, no company name, nothing about what the assistant is for. The model cannot know what it
was never told.

Honest note: the fake model's answer in that test is scripted, so the test does not prove what a
real model says. What it does prove is the cause: the request contains no Acme identity. Any model
would have to guess.

**Fixed in layer 2** with a versioned system prompt that tells the model it is Acme's assistant.
The test will flip there: the system message will be present and the answer will mention Acme.

## Tradeoffs and what this layer does not solve

- **Whole history every time.** Each request sends every earlier message. A long chat will
  eventually overflow the model's context window. Layer 2 adds a token budget that trims old messages.
- **One timeout for the whole request** (`LLM_TIMEOUT_MS`, default 2 minutes), not "no data for N
  seconds". Simple, but a very long answer on a slow CPU can be cut off. Raise it if so.
- **An empty partial answer is not saved.** If you leave before the first token, only your
  question is stored.
- **A foreign conversation costs one extra query** per call to check ownership. Fine at this size.
- **No auth.** Everyone is `DEV_USER_ID`. Layer 5 replaces the inside of `identity` without
  changing `getCurrentUser(c)`.
- **No rate limit, no cache, no guardrails.** Later layers.
- **The model still makes things up** and knows nothing about Acme's policies. Layers 2 and 3.
