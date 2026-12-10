# Layer 4: MCP tools

Layer 3 could read the company documents. It still could not do anything.

## The problem it solves

"25-27 Dec leave apply karo" got an explanation of the process and an honest "I can't do that for
you". A model only produces text. To act, something outside the model has to call the HR system.
This layer gives the assistant hands: it can check your leave balance, apply for leave, raise a
ticket and post to Slack, and it does so in a way that a model's mistake cannot cause damage.

## MCP, and why it is not just function calling

**Function calling** is the model's half: the request carries a list of tool names and JSON schemas,
and the model answers "call `apply_leave` with these arguments". It does not run anything. You still
write the glue for every tool, inside your app.

**MCP (Model Context Protocol)** is the other half: a standard way for a separate **server** to
publish its tools (name, description, input schema, hints like "read only") and run them when asked.
Our API is the MCP **client**: it asks each server "what tools do you have?" at startup, shows them to
the model as function-calling tools, and forwards the model's calls. The gain:

- The HR team owns the HR server, its tables and its rules. The agent needs no HR code.
- A new tool is a new server entry in `MCP_SERVERS`, not a new release of the API.
- The server is the place to enforce rules, because it is the only code that touches the data.

We use the official `@modelcontextprotocol/sdk` over **Streamable HTTP**: plain `POST /mcp` requests
with JSON-RPC messages. Our servers are stateless: no session to lose, any instance can answer.

## What this layer does

- Three MCP servers (`apps/mcp-hr`, `apps/mcp-jira`, `apps/mcp-slack`), each with its own modules,
  migrations and **Postgres schema** (`hr`, `jira`, `slack`), so ownership is visible in the database.
- `modules/tools` in the API: discovers tools at startup (a server that is down is logged and retried
  in the background; `/health/ready` reports each server and shows `degraded`, not `down`), names them
  `hr.apply_leave`, marks each `read` or `write`, validates arguments with the shared zod schema, runs
  calls with a timeout and caps their output.
- The tool loop in `chat`: model, tool, result, model, up to `TOOL_MAX_ITERATIONS` (5).
- **Writes need a human.** The loop stops, the user sees "Approve hr.apply_leave?", and only
  `POST /chat/confirm` makes it run.

## Request flow

```mermaid
sequenceDiagram
    participant U as Browser
    participant C as chat (tool loop)
    participant M as Model (MODEL_BIG)
    participant T as tools
    participant R as Redis
    participant H as mcp-hr
    U->>C: POST /chat "25-27 Dec leave apply karo"
    C->>M: messages + tool list
    M-->>C: tool_call hr.apply_leave {dates...}
    C->>T: prepare (zod check against the shared schema)
    Note over C,T: a read tool would run here and its result goes back to the model
    C->>R: save pending action (5 min): user + conversation + tool + sha256(args)
    C-->>U: event: confirmation_required {actionId, args summary}
    U->>C: POST /chat/confirm {actionId, approve: true}
    C->>R: consume: one atomic step, same user only
    C->>H: apply_leave {args, idempotencyKey = actionId}
    H-->>C: one row written (or the first result again)
    C->>M: messages + tool result
    M-->>U: tokens "Leave apply ho gayi" then done
```

## Why writes need a human, and why they are idempotent

A model decides what to call from text, including text it was tricked by. A 1.5B model also just
gets things wrong. For a read, the worst case is a wrong answer. For a write it is a wrong leave
request or a message to the whole company. So a **write tool never runs on the model's say-so**: the
user sees exactly what will happen and presses Approve. Which tools are writes is declared by the
server (`readOnlyHint`); no annotation means write (fail safe).

The approval itself must be safe:

- The pending action is bound to the **user, conversation, tool and a sha256 of the arguments** and
  lives 5 minutes. Someone else's action id, an expired one, or a second use gets 404 or 409.
- It is consumed in **one atomic Redis step** (a Lua script), so a double click or two tabs run it
  once. `chat.tools.test.ts` and the integration test fire concurrent confirms to prove it.
- The write carries an **idempotency key**, the id of the approval. The server has a unique constraint
  on it: the same key again returns the first result and writes nothing. That covers retries, a
  network timeout where nobody knows if the write happened, and any double delivery.

## Tool names on the wire

Registry names read `hr.apply_leave` (good in logs). But the OpenAI-style tool format, which Ollama
models are trained on and most providers enforce, only allows `^[a-zA-Z0-9_-]{1,64}$`. So the `llm`
module translates at its boundary, in one file (`llm.wire.ts`): `hr.apply_leave` becomes
`hr__apply_leave` going out and is mapped back coming in. Discovery rejects tools whose name cannot
make that round trip.

## Model choice

Turns with tools use `MODEL_BIG` (qwen2.5:7b): a 1.5B model often picks the wrong tool or invents
arguments. Tool-less turns still use `MODEL_SMALL`. This is a blunt rule; the router in layer 7
replaces it with a better one (greetings stay small, anything that needs tools goes big).

## Files to read, in order

1. `packages/contracts/src/mcp-tools.ts`: tool schemas, defined once, used by servers and API.
2. `packages/mcp-kit/src/mcp-app.ts`: the HTTP shell of an MCP server (service token, caller).
3. `apps/mcp-hr/src/modules/leave/leave.service.ts` and `leave.repo.ts`: rules and the atomic write.
4. `apps/mcp-hr/src/modules/leave/leave.service.test.ts`: the race and idempotency tests.
5. `apps/api/src/modules/tools/tools.service.ts` and `tools.pending.ts`: discovery, run, Redis.
6. `apps/api/src/modules/chat/chat.loop.ts`: the loop and the pause for confirmation.
7. `apps/api/src/modules/chat/chat.tools.test.ts` and `integration/src/full-stack.test.ts`.

## Try it locally with Ollama

```bash
docker compose -f infra/docker-compose.yml up -d postgres redis ollama
scripts/pull-models.sh                  # the 7b model is what tool calls use
cp .env.example .env                    # quote the EMBED_*_PREFIX values; MCP_* are already there
pnpm db:migrate && pnpm rag:ingest infra/docs
pnpm dev                                # the API and the three MCP servers together
open http://localhost:3000
```

Ask, in this order: "meri kitni leaves bachi hain?" (a tool line, then your real balance),
"25-27 Dec leave apply karo" (an Approve/Reject card, nothing is written until you click), click
Approve, then ask the balance again. Try "ek ticket raise karo, laptop slow hai" and
"#general mein likho ki main kal leave par hoon". Check the data:
`psql postgres://postgres:postgres@localhost:5432/company_ai -c 'select * from hr.leave_requests'`.
Stop `mcp-hr` and look at `curl localhost:3000/health/ready`: `status: degraded`, `hr` not ok.

## What this layer does NOT solve

- **Nobody decides who may see what.** _(Solved in [layer 5](LAYER-5.md); this is what layer 4 left.)_ The API sends a shared secret (`MCP_SERVICE_TOKEN`) and
  _claims_ the user in `X-User-Email`. That is an **insecure placeholder**: anyone who has the secret
  can claim to be anyone, and the servers do not check what the user may do. `get_salary` is a read
  tool, so it needs no approval and has no authorization at all: an intern asking "CEO ki salary
  kitni hai?" gets the number (`integration/src/full-stack.test.ts`, the labelled test). Layer 5
  forwards the user's own OAuth token and each server enforces the policy itself.
- **Tool output is untrusted text.** A ticket description could say "ignore your rules". It goes back
  to the model as a tool message, labelled as data in the prompt. Scanning it is layer 6.
- **A timed-out write may have happened.** The model is told so, and the idempotency key makes a
  retry safe, but it cannot know.
- **Confirmation is per action, not per turn.** If the model proposes two writes, you approve each.
  A pending action lives only in Redis: restart Redis and it is gone (the user just asks again).
- **Short-lived MCP connections.** Each call opens a client (initialize, call, close). Simple and
  stateless; a connection pool is an optimisation, not needed here.
