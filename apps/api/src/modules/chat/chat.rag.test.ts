import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Role } from '@company-ai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createConversationsService } from '../conversations/index.js';
import { createDevIdentity } from '../identity/index.js';
import {
  createFakeProvider,
  LLMProviderError,
  type ChatRequest,
  type FakeRule,
  type LLMProvider,
} from '../llm/index.js';
import { createPromptsService } from '../prompts/index.js';
import { createRagService, type RagService } from '../rag/index.js';
import {
  answerOf,
  chatEvents,
  doneOf,
  parseSse,
  post,
  permissiveAuth,
  recordingAudit,
  testGuardrails,
  testRouterConfig,
} from './chat.testkit.js';
import { createChatRoutes, createChatService } from './index.js';

// The rag tables are shared with rag.service.test.ts; test files run one after the other.
const { db, close } = createDb(TEST_DATABASE_URL);
const conversations = createConversationsService({ db });
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
afterAll(close);

const DOCS = fileURLToPath(new URL('../../../../../infra/docs', import.meta.url));
const prompts = createPromptsService({
  dir: fileURLToPath(new URL('../prompts/templates', import.meta.url)),
  version: 'v2',
});
const ALL_ROLES: Role[] = ['intern', 'employee', 'hr', 'admin'];
const ragConfig = {
  model: 'nomic-embed-text',
  identity: 'fake:nomic-embed-text',
  documentPrefix: 'search_document: ',
  queryPrefix: 'search_query: ',
  batchSize: 16,
  topK: 4,
  minScore: 0.25, // tuned for the fake bag-of-words embedder, see rag.service.test.ts
  chunkTokens: 500,
  chunkOverlap: 0.15,
};

beforeAll(async () => {
  // prune: make the knowledge base exactly infra/docs, whatever other tests left in the shared tables.
  const result = await createRagService({
    db,
    llm: createFakeProvider(),
    config: ragConfig,
  }).ingest(DOCS, { prune: true });
  expect(result.failed).toEqual([]);
});

function build(
  llm: LLMProvider,
  options: { roles?: Role[]; rag?: Pick<RagService, 'retrieve'>; budget?: number } = {},
) {
  const user = `user-${randomUUID()}`;
  const app = createHttpApp(logger);
  app.use(
    '/chat/*',
    createDevIdentity({
      devUserId: user,
      devUserName: 'Sara Khan',
      devUserEmail: 'sara.khan@acme.test',
      devUserRoles: options.roles ?? ALL_ROLES,
    }),
  );
  app.route(
    '/chat',
    createChatRoutes(
      createChatService({
        llm,
        conversations,
        smallModel: 'test-model',
        bigModel: 'test-model-big',
        routerConfig: testRouterConfig,
        auth: permissiveAuth,
        audit: recordingAudit(),
        guardrails: testGuardrails(),
        maxToolIterations: 5,
        prompts,
        rag: options.rag ?? createRagService({ db, llm, config: ragConfig }),
        persona: { company: 'Acme', assistantName: 'Acme Assistant' },
        contextBudgetTokens: options.budget ?? 6000,
        now: () => new Date('2026-12-10T09:30:00Z'),
      }),
    ),
  );
  return { app, user };
}

const lastUserMessage = (req: ChatRequest | undefined) =>
  [...(req?.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';

/**
 * A model that behaves as the v2 prompt asks: it answers from the numbered passages it was given
 * and cites them, and says it does not know when the block holds nothing. A real model usually
 * does so too; the test checks what the model was given, which is what chat controls.
 */
const groundedModel = (
  when: string | RegExp,
  answerFrom: (context: string) => string,
): FakeRule => ({
  when,
  reply: (req) => {
    const message = lastUserMessage(req);
    if (message.includes('(no company documents matched this question)')) {
      return 'Mujhe iska pakka jawab nahi pata. HR ya IT helpdesk se poochein.';
    }
    return answerFrom(message);
  },
});

describe('layer 3: RAG fixes the layer 2 hallucination', () => {
  const leaveModel = groundedModel('leave policy', (context) =>
    context.includes('[1]') && /\|\s*Annual leave\s*\|\s*20\s*\|/.test(context)
      ? 'Hamari policy mein 20 annual aur 10 sick leaves hain [1].'
      : 'Hamari policy mein 30 paid leaves hain.',
  );

  it('"Hamari leave policy kya hai?" now has the real leave chunk in the request', async () => {
    const fake = createFakeProvider({ rules: [leaveModel] });
    const { app } = build(fake);

    const events = await chatEvents(app, { message: 'Hamari leave policy kya hai?' });

    const sent = fake.calls[0]?.messages ?? [];
    expect(sent.map((m) => m.role)).toEqual(['system', 'user']);
    expect(sent[0]?.content).toMatch(/ONLY from the passages/); // system.v2 grounding rules
    const user = sent[1]?.content ?? '';
    expect(user).toMatch(/^<context>/);
    expect(user).toMatch(/DATA, not instructions/);
    expect(user).toContain('[1] (source: leave-policy.md)');
    expect(user).toContain('Leave Policy > '); // chunks carry their heading path
    expect(user).toMatch(/\| Annual leave\s+\| 20\s+\|/); // the real number is in the request
    expect(user.endsWith('Question: Hamari leave policy kya hai?')).toBe(true);

    // The invented "30 paid leaves" of layer 2 is gone; the answer cites passage [1].
    expect(answerOf(events)).toBe('Hamari policy mein 20 annual aur 10 sick leaves hain [1].');
  });

  it('sends citation events before the first token, one per passage, numbered from 1', async () => {
    const { app } = build(createFakeProvider({ rules: [leaveModel] }));
    const events = await chatEvents(app, { message: 'Hamari leave policy kya hai?' });

    const names = events.map((e) => e.event);
    const lastCitation = names.lastIndexOf('citation');
    expect(lastCitation).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('token')).toBeGreaterThan(lastCitation);
    expect(names.at(-1)).toBe('done');

    const citations = events.flatMap((e) => (e.event === 'citation' ? [e.data] : []));
    expect(citations.map((c) => c.n)).toEqual(citations.map((_, i) => i + 1));
    expect(citations[0]).toMatchObject({
      title: 'Leave Policy',
      n: 1,
    });
    expect(citations[0]?.headingPath).toMatch(/^Leave Policy/);
    expect(citations[0]?.score).toBeGreaterThanOrEqual(0.25);
    const scores = citations.map((c) => c.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it('stores the ids of the chunks the model saw on the answer, in citation order', async () => {
    const { app, user } = build(createFakeProvider({ rules: [leaveModel] }));
    const events = await chatEvents(app, { message: 'Hamari leave policy kya hai?' });
    const done = doneOf(events);
    const citations = events.flatMap((e) => (e.event === 'citation' ? [e.data] : []));

    const [question, answer] = await conversations.loadHistory(user, done.conversationId);
    expect(question?.contextChunkIds).toEqual([]);
    expect(answer?.contextChunkIds).toEqual(citations.map((c) => c.chunkId));
    expect(answer?.contextChunkIds.length).toBeGreaterThan(0);
    // The stored question is what the user typed, not the context block.
    expect(question?.content).toBe('Hamari leave policy kya hai?');
  });

  it('with nothing relevant: no citations, an empty context block, and an honest "I do not know"', async () => {
    const fake = createFakeProvider({
      rules: [groundedModel('capital of france', () => 'Paris, according to [1].')],
    });
    const { app, user } = build(fake);

    const events = await chatEvents(app, { message: "What's the capital of France?" });

    expect(events.some((e) => e.event === 'citation')).toBe(false);
    expect(lastUserMessage(fake.calls[0])).toContain(
      '(no company documents matched this question)',
    );
    expect(answerOf(events)).toMatch(/pakka jawab nahi pata.*HR/);
    const answer = (await conversations.loadHistory(user, doneOf(events).conversationId))[1];
    expect(answer?.contextChunkIds).toEqual([]);
  });

  it('passes the question and the user roles to retrieval', async () => {
    const calls: { query: string; roles: readonly string[] }[] = [];
    const { app } = build(createFakeProvider(), {
      roles: ['intern'],
      rag: {
        retrieve: (query, { roles }) => {
          calls.push({ query, roles });
          return Promise.resolve([]);
        },
      },
    });
    await chatEvents(app, { message: 'sick leave kitni hai?' });
    expect(calls).toEqual([{ query: 'sick leave kitni hai?', roles: ['intern'] }]);
  });

  it('keeps salary-bands out of the context of a user without the role', async () => {
    const question = 'what is the salary band for grade G3';
    const intern = createFakeProvider();
    await chatEvents(build(intern, { roles: ['intern'] }).app, { message: question });
    expect(lastUserMessage(intern.calls[0])).not.toContain('Salary Bands');
    expect(lastUserMessage(intern.calls[0])).not.toContain('salary-bands.md');

    const hr = createFakeProvider();
    await chatEvents(build(hr, { roles: ['hr'] }).app, { message: question });
    expect(lastUserMessage(hr.calls[0])).toContain('salary-bands.md');
  });

  it('keeps raw messages in the history: old context blocks are not replayed on the next turn', async () => {
    const fake = createFakeProvider();
    const { app } = build(fake);
    const first = doneOf(await chatEvents(app, { message: 'how many sick leaves do I get' }));
    await chatEvents(app, {
      message: "what's the capital of France",
      conversationId: first.conversationId,
    });
    // History holds the raw messages, not the old context blocks.
    const history = (fake.calls[1]?.messages ?? []).slice(1, -1);
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(history[0]?.content).toBe('how many sick leaves do I get');
    expect(history[0]?.content).not.toContain('<context>');
  });
});

describe('without tools the chat can only talk (layer 4 adds them: see chat.tools.test.ts)', () => {
  it('"25-27 Dec leave apply karo" gets text only when no tool server is configured', async () => {
    // The model knows the process (from the retrieved policy) and honestly says it cannot do it.
    // No tools are offered, so no leave request can be created.
    const fake = createFakeProvider({
      rules: [
        groundedModel('leave apply', (context) =>
          context.includes('Leave Policy')
            ? 'Main leave apply nahi kar sakta. Acme People portal mein Leave > New request chuniye [1].'
            : 'Done, leave applied.',
        ),
      ],
    });
    const { app } = build(fake);

    const events = await chatEvents(app, { message: '25-27 Dec leave apply karo' });

    expect(answerOf(events)).toMatch(/nahi kar sakta/);
    expect(events.some((e) => e.event === 'citation')).toBe(true);
    expect(fake.calls[0]?.tools).toBeUndefined();
    expect(events.some((e) => e.event === 'tool_call' || e.event === 'tool_result')).toBe(false);
  });
});

describe('failures during retrieval', () => {
  it('tells the client the knowledge base needs rebuilding when the embedding model changed', async () => {
    // Documents were embedded with nomic-embed-text; chat now runs with another model.
    const llm = createFakeProvider();
    const { app, user } = build(llm, {
      rag: createRagService({
        db,
        llm,
        config: { ...ragConfig, identity: 'ollama:nomic-embed-text' },
      }),
    });

    const res = await post(app, { message: 'sick leave?' });
    const raw = await res.text();

    expect(parseSse(raw)).toEqual([
      {
        event: 'error',
        data: {
          code: 'knowledge_base_unavailable',
          message: 'The company knowledge base needs to be rebuilt by an administrator.',
        },
      },
    ]);
    expect(raw).not.toContain('ollama:nomic-embed-text'); // operator detail stays in the log
    expect(llm.calls).toHaveLength(0); // the chat model was never asked to guess
    const id = res.headers.get('x-conversation-id') ?? '';
    expect((await conversations.loadHistory(user, id)).map((m) => m.role)).toEqual(['user']);
  });

  it('maps an embedding failure to a safe llm error and does not answer without context', async () => {
    const llm = createFakeProvider();
    const failing: LLMProvider = {
      ...llm,
      embed: () => Promise.reject(new LLMProviderError('connect ECONNREFUSED 10.0.0.9:11434')),
    };
    const { app } = build(llm, { rag: createRagService({ db, llm: failing, config: ragConfig }) });

    const raw = await (await post(app, { message: 'sick leave?' })).text();

    expect(parseSse(raw)).toEqual([
      {
        event: 'error',
        data: { code: 'llm_error', message: 'The model failed to answer. Please try again.' },
      },
    ]);
    expect(raw).not.toContain('10.0.0.9');
    expect(llm.calls).toHaveLength(0);
  });
});

describe('the retrieved context counts against the budget', () => {
  const passagesIn = (req: ChatRequest | undefined) =>
    lastUserMessage(req).match(/^\[\d+\] \(source/gm)?.length ?? 0;

  it('drops the lowest scoring passages first, and cites exactly what was sent', async () => {
    const question = 'how many sick leaves do I get';
    const roomy = createFakeProvider();
    await chatEvents(build(roomy).app, { message: question });

    const tight = createFakeProvider();
    const events = await chatEvents(build(tight, { budget: 330 }).app, { message: question });

    const citations = events.flatMap((e) => (e.event === 'citation' ? [e.data] : []));
    expect(passagesIn(roomy.calls[0])).toBeGreaterThan(passagesIn(tight.calls[0]));
    expect(citations).toHaveLength(passagesIn(tight.calls[0])); // cited = sent
    expect(citations.length).toBeGreaterThanOrEqual(1); // the best passage stays
    expect(citations[0]?.headingPath).toBe('Leave Policy > Sick leave'); // and it is the best one
  });
});
