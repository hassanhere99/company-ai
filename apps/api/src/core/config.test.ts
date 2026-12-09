import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const valid = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
};

describe('loadConfig', () => {
  it('applies defaults and coerces PORT', () => {
    const config = loadConfig({ ...valid, PORT: '8080' });
    expect(config).toMatchObject({ PORT: 8080, NODE_ENV: 'development', LOG_LEVEL: 'info' });
  });

  it('defaults the LLM settings to local Ollama', () => {
    expect(loadConfig(valid)).toMatchObject({
      LLM_PROVIDER: 'ollama',
      OLLAMA_URL: 'http://localhost:11434',
      MODEL_SMALL: 'qwen2.5:1.5b',
      MODEL_BIG: 'qwen2.5:7b',
      DEV_USER_ID: 'dev-user',
    });
  });

  it('rejects an unknown LLM_PROVIDER', () => {
    expect(() => loadConfig({ ...valid, LLM_PROVIDER: 'openai' })).toThrow(/LLM_PROVIDER/);
  });

  it('lists every problem at once with the variable name', () => {
    try {
      loadConfig({ PORT: 'abc', REDIS_URL: 'http://nope' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('DATABASE_URL: DATABASE_URL is required');
      expect(message).toContain('PORT');
      expect(message).toContain('REDIS_URL: must start with redis://');
    }
  });
});

describe('loadConfig: prompt settings', () => {
  it('defaults to prompt v2 and a 6000 token budget', () => {
    expect(loadConfig(valid)).toMatchObject({
      SYSTEM_PROMPT_VERSION: 'v2',
      CONTEXT_BUDGET_TOKENS: 6000,
      COMPANY_NAME: 'Acme',
    });
  });

  it.each(['../secrets', 'v1/../../x', '', 'a b'])(
    'rejects %j as a prompt version (it becomes part of a file name)',
    (version) => {
      expect(() => loadConfig({ ...valid, SYSTEM_PROMPT_VERSION: version })).toThrow(
        /SYSTEM_PROMPT_VERSION/,
      );
    },
  );

  it('defaults leave room: 6000 budget + answer cap fit in the 8192 window', () => {
    expect(loadConfig(valid)).toMatchObject({ OLLAMA_NUM_CTX: 8192, LLM_MAX_OUTPUT_TOKENS: 1024 });
  });

  it('rejects a budget that does not fit the model window, with a clear message', () => {
    expect(() => loadConfig({ ...valid, CONTEXT_BUDGET_TOKENS: '7000' })).toThrow(
      /CONTEXT_BUDGET_TOKENS: 7000 is too large: it must be at most 6092/,
    );
    expect(() =>
      loadConfig({ ...valid, OLLAMA_NUM_CTX: '2048', LLM_MAX_OUTPUT_TOKENS: '2048' }),
    ).toThrow(/CONTEXT_BUDGET_TOKENS/);
  });

  it('accepts exactly the largest budget that fits', () => {
    expect(loadConfig({ ...valid, CONTEXT_BUDGET_TOKENS: '6092' }).CONTEXT_BUDGET_TOKENS).toBe(
      6092,
    );
  });

  it.each(['0', '-5', 'many'])('rejects CONTEXT_BUDGET_TOKENS=%s', (budget) => {
    expect(() => loadConfig({ ...valid, CONTEXT_BUDGET_TOKENS: budget })).toThrow(
      /CONTEXT_BUDGET_TOKENS/,
    );
  });
});

describe('loadConfig: retrieval settings', () => {
  it('has defaults for nomic-embed-text, including its task prefixes', () => {
    expect(loadConfig(valid)).toMatchObject({
      EMBED_MODEL: 'nomic-embed-text',
      EMBED_DOCUMENT_PREFIX: 'search_document: ',
      EMBED_QUERY_PREFIX: 'search_query: ',
      OLLAMA_EMBED_NUM_CTX: 2048,
      RAG_TOP_K: 4,
      RAG_MIN_SCORE: 0.55,
      RAG_CHUNK_TOKENS: 500,
      RAG_CHUNK_OVERLAP: 0.15,
    });
  });

  it('lets another model drop the prefixes', () => {
    const config = loadConfig({
      ...valid,
      EMBED_MODEL: 'other',
      EMBED_DOCUMENT_PREFIX: '',
      EMBED_QUERY_PREFIX: '',
    });
    expect(config).toMatchObject({ EMBED_DOCUMENT_PREFIX: '', EMBED_QUERY_PREFIX: '' });
  });

  it.each([
    ['RAG_MIN_SCORE', '1.5'],
    ['RAG_MIN_SCORE', '-0.1'],
    ['RAG_TOP_K', '0'],
    ['RAG_CHUNK_OVERLAP', '0.9'],
    ['RAG_CHUNK_TOKENS', '10'],
    ['RAG_EMBED_BATCH_SIZE', '0'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadConfig({ ...valid, [name]: value })).toThrow(new RegExp(name));
  });

  it('gives the dev user every role by default, and parses a list', () => {
    expect(loadConfig(valid).DEV_USER_ROLES).toEqual(['intern', 'employee', 'hr', 'admin']);
    expect(loadConfig({ ...valid, DEV_USER_ROLES: ' intern , employee ' }).DEV_USER_ROLES).toEqual([
      'intern',
      'employee',
    ]);
  });

  it.each(['ceo', 'intern,root', ''])('rejects DEV_USER_ROLES=%j', (roles) => {
    expect(() => loadConfig({ ...valid, DEV_USER_ROLES: roles })).toThrow(/DEV_USER_ROLES/);
  });
});

describe('loadConfig: tools', () => {
  const server = { name: 'hr', url: 'http://localhost:3101/mcp' };
  const token = 'a-service-token-of-16+';

  it('has no tools by default, and sensible loop limits', () => {
    expect(loadConfig(valid)).toMatchObject({
      MCP_SERVERS: [],
      TOOL_MAX_ITERATIONS: 5,
      TOOL_TIMEOUT_MS: 10_000,
      TOOL_CONFIRM_TTL_SECONDS: 300,
      DEV_USER_EMAIL: 'dev.user@acme.test',
    });
  });

  it('parses MCP_SERVERS from JSON and needs the service token with it', () => {
    const env = { ...valid, MCP_SERVERS: JSON.stringify([server]) };
    expect(() => loadConfig(env)).toThrow(/MCP_SERVICE_TOKEN/);
    expect(loadConfig({ ...env, MCP_SERVICE_TOKEN: token }).MCP_SERVERS).toEqual([server]);
  });

  it.each([
    ['not JSON', 'nope'],
    [
      'a dotted name (it would break "hr.apply_leave")',
      JSON.stringify([{ ...server, name: 'h.r' }]),
    ],
    ['a bad url', JSON.stringify([{ ...server, url: 'localhost' }])],
    ['duplicate names', JSON.stringify([server, server])],
  ])('rejects MCP_SERVERS with %s', (_name, value) => {
    expect(() => loadConfig({ ...valid, MCP_SERVICE_TOKEN: token, MCP_SERVERS: value })).toThrow(
      /MCP_SERVERS/,
    );
  });

  it('lower-cases and validates the dev user email (it goes into a header)', () => {
    expect(loadConfig({ ...valid, DEV_USER_EMAIL: 'Sara.Khan@Acme.test' }).DEV_USER_EMAIL).toBe(
      'sara.khan@acme.test',
    );
    expect(() => loadConfig({ ...valid, DEV_USER_EMAIL: 'a@b.c\nX-Evil: 1' })).toThrow(
      /DEV_USER_EMAIL/,
    );
  });
});
