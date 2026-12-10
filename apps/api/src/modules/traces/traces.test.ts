import { randomBytes, randomUUID } from 'node:crypto';
import type { Role } from '@company-ai/contracts';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createAuditService } from '../audit/index.js';
import { createConversationsService } from '../conversations/index.js';
import { createDevIdentity } from '../identity/index.js';
import type { ChunkDescription } from '../rag/index.js';
import { createUsageService } from '../usage/index.js';
import { createTracesRoutes, createTracesService } from './index.js';

const { db, close } = createDb(TEST_DATABASE_URL);
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const conversations = createConversationsService({ db });
const usage = createUsageService({ db, logger });
const audit = createAuditService({ db, logger });
afterAll(close);

const SICK: ChunkDescription = {
  chunkId: randomUUID(),
  documentId: randomUUID(),
  title: 'Leave Policy',
  sourcePath: 'leave-policy.md',
  headingPath: 'Leave Policy > Sick leave',
};
const GONE = randomUUID();
const known = new Map([[SICK.chunkId, SICK]]);

const service = createTracesService({
  conversations,
  usage,
  audit,
  rag: {
    describeChunks: (ids) =>
      Promise.resolve(
        ids.flatMap((id) => (known.has(id) ? [known.get(id) as ChunkDescription] : [])),
      ),
  },
  jaegerUiUrl: 'http://jaeger.example:16686/',
});

function appFor(roles: Role[]) {
  const app = createHttpApp(logger);
  app.use(
    '/admin/*',
    createDevIdentity({
      devUserId: 'admin-user',
      devUserName: 'A',
      devUserEmail: 'a@acme.test',
      devUserRoles: roles,
    }),
  );
  app.route('/admin/messages', createTracesRoutes(service));
  return app;
}

/** One request that answered with a tool call and a cited answer, written the way the chat module writes it. */
async function storeAnswer(traceId: string, userId = `user-${randomUUID()}`) {
  const conv = await conversations.create(userId);
  await conversations.append(userId, conv.id, { role: 'user', content: 'sick leave?', traceId });
  await conversations.append(userId, conv.id, {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'call_1', name: 'hr.get_leave_balance', arguments: { who: 'me' } }],
    model: 'big-model',
    route: 'big',
    traceId,
  });
  await conversations.append(userId, conv.id, {
    role: 'tool',
    content: '{"annual":6}',
    toolCallId: 'call_1',
    toolName: 'hr.get_leave_balance',
    traceId,
  });
  const answer = await conversations.append(userId, conv.id, {
    role: 'assistant',
    content: 'You get 10 sick days [1].',
    prompt: { version: 'v3', hash: 'abc123' },
    contextChunkIds: [SICK.chunkId, GONE],
    model: 'big-model',
    route: 'big',
    traceId,
  });
  await usage.record({
    requestId: randomUUID(),
    userSub: userId,
    model: 'small-model',
    route: 'small',
    reason: 'strong_context',
    promptTokens: 100,
    completionTokens: 5,
    latencyMs: 40,
    cacheResult: 'miss',
    outcome: 'refusal',
    traceId,
  });
  await usage.record({
    requestId: randomUUID(),
    userSub: userId,
    model: 'big-model',
    route: 'big',
    reason: 'escalated_refusal',
    escalated: true,
    promptTokens: 120,
    completionTokens: 30,
    latencyMs: 90,
    cacheResult: 'miss',
    traceId,
  });
  await audit.record({
    userSub: userId,
    userRoles: ['employee'],
    tool: 'hr.get_leave_balance',
    args: { who: 'me', password: 'hunter2' },
    decision: 'allowed',
    decidedBy: 'api',
    requestId: randomUUID(),
    traceId,
  });
  return answer;
}

const newTrace = () => randomBytes(16).toString('hex');

describe('GET /admin/messages/:id/trace', () => {
  it('explains an answer: model, route, prompt, sources, tool calls, decisions and the Jaeger link', async () => {
    const traceId = newTrace();
    const answer = await storeAnswer(traceId);

    const res = await appFor(['admin']).request(`/admin/messages/${answer.id}/trace`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      messageId: answer.id,
      model: 'big-model',
      route: 'big',
      prompt: { version: 'v3', hash: 'abc123' },
      cached: false,
      cacheResult: 'miss',
      traceId,
      jaegerUrl: `http://jaeger.example:16686/trace/${traceId}`,
      citations: [{ n: 1, title: 'Leave Policy', headingPath: 'Leave Policy > Sick leave' }],
      missingChunkIds: [GONE],
      toolCalls: [{ id: 'call_1', name: 'hr.get_leave_balance', decision: 'allowed' }],
    });
    expect(
      (body.llmCalls as { model: string; escalated: boolean }[]).map((c) => [c.model, c.escalated]),
    ).toEqual([
      ['small-model', false],
      ['big-model', true],
    ]);
    const rows = body.audit as { tool: string; args: Record<string, unknown> }[];
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('hunter2'); // the audit log stores redacted arguments
  });

  it('never returns the text of any message', async () => {
    const answer = await storeAnswer(newTrace());
    const res = await appFor(['admin']).request(`/admin/messages/${answer.id}/trace`);
    const text = await res.text();
    expect(text).not.toContain('You get 10 sick days');
    expect(text).not.toContain('sick leave?');
    expect(text).not.toContain('"annual"');
  });

  it('keeps the other facts when the message has no trace id, and gives no Jaeger link', async () => {
    const user = `user-${randomUUID()}`;
    const conv = await conversations.create(user);
    const stored = await conversations.append(user, conv.id, {
      role: 'assistant',
      content: 'old answer',
      model: 'small-model',
      route: 'small',
    });
    const res = await appFor(['admin']).request(`/admin/messages/${stored.id}/trace`);
    expect(await res.json()).toMatchObject({
      model: 'small-model',
      traceId: null,
      jaegerUrl: null,
      cacheResult: null,
      toolCalls: [],
      llmCalls: [],
      audit: [],
    });
  });

  it.each([['intern'], ['employee'], ['hr']] as [Role][])('is 403 for a %s', async (role) => {
    const answer = await storeAnswer(newTrace());
    const res = await appFor([role]).request(`/admin/messages/${answer.id}/trace`);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('big-model');
  });

  it('is 404 for an unknown message and 400 for something that is not an id', async () => {
    const app = appFor(['admin']);
    expect((await app.request(`/admin/messages/${randomUUID()}/trace`)).status).toBe(404);
    expect((await app.request('/admin/messages/not-a-uuid/trace')).status).toBe(400);
  });
});
