import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertLocal, judge, loadDocuments } from './judge.js';

let server: Server;
let url = '';
let reply: { status: number; content: string } = { status: 200, content: '' };
const seen: Record<string, unknown>[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen.push({ path: req.url, ...(JSON.parse(body) as object) });
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { content: reply.content } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const input = {
  question: 'How many sick days?',
  answer: 'You get 10 sick days [1].',
  sources: [{ title: 'Leave Policy', text: 'You get 10 sick leave days per year.' }],
};

describe('judge', () => {
  it('sends the rubric, the cited documents and the answer, with the context and output limits set explicitly', async () => {
    reply = { status: 200, content: '{"supported": true, "reason": "10 days is in the policy"}' };
    const verdict = await judge({ ollamaUrl: url, model: 'qwen2.5:7b' }, input);
    expect(verdict).toEqual({ supported: true, reason: '10 days is in the policy' });
    const request = seen.at(-1) as {
      path: string;
      model: string;
      stream: boolean;
      format: string;
      options: Record<string, number>;
      messages: { role: string; content: string }[];
    };
    expect(request).toMatchObject({
      path: '/api/chat',
      model: 'qwen2.5:7b',
      stream: false,
      format: 'json',
      options: { num_ctx: 8192, num_predict: 200, temperature: 0 },
    });
    expect(request.messages[0]?.content).toContain('EVERY factual claim');
    expect(request.messages[1]?.content).toContain('### Leave Policy');
    expect(request.messages[1]?.content).toContain('Answer: You get 10 sick days [1].');
  });

  it('reports an unsupported answer with the reason', async () => {
    reply = {
      status: 200,
      content: '{"supported": false, "reason": "the policy says 10, not 14"}',
    };
    expect(await judge({ ollamaUrl: url, model: 'm' }, input)).toMatchObject({ supported: false });
  });

  it.each([
    ['not JSON', { status: 200, content: 'looks fine to me' }, /not answer with JSON/],
    ['JSON that is not a verdict', { status: 200, content: '{"ok": 1}' }, /not a verdict/],
    ['an HTTP error', { status: 500, content: '' }, /HTTP 500/],
  ])('fails loudly on %s instead of guessing a verdict', async (_name, answer, message) => {
    reply = answer;
    await expect(judge({ ollamaUrl: url, model: 'm' }, input)).rejects.toThrow(message);
  });

  it('only talks to this machine', () => {
    expect(() => assertLocal('http://localhost:11434')).not.toThrow();
    expect(() => assertLocal('http://127.0.0.1:11434')).not.toThrow();
    expect(() => assertLocal('https://api.example.com')).toThrow(/only talks to a local Ollama/);
    expect(() => assertLocal('http://10.0.0.5:11434')).toThrow(/local Ollama/);
  });
});

describe('loadDocuments', () => {
  it('keys the real company documents by their title', async () => {
    const docs = await loadDocuments(new URL('../../infra/docs', import.meta.url).pathname);
    expect(docs.get('Leave Policy')).toContain('Sick leave');
    expect(docs.size).toBe(8);
  });
});
