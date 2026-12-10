import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';
import { MODEL_LOCK } from './model-lock.js';

const valid = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  AUTH_MODE: 'dev', // most tests are not about authentication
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
  it('defaults to prompt v3 and a 6000 token budget', () => {
    expect(loadConfig(valid)).toMatchObject({
      SYSTEM_PROMPT_VERSION: 'v3',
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
  const secret = 'a-client-secret';

  it('has no tools by default, and sensible loop limits', () => {
    expect(loadConfig(valid)).toMatchObject({
      MCP_SERVERS: [],
      TOOL_MAX_ITERATIONS: 5,
      TOOL_TIMEOUT_MS: 10_000,
      TOOL_CONFIRM_TTL_SECONDS: 300,
      DEV_USER_EMAIL: 'dev.user@acme.test',
    });
  });

  it('parses MCP_SERVERS from JSON; they need OIDC and the API client secret', () => {
    const env = { ...valid, MCP_SERVERS: JSON.stringify([server]) };
    expect(() => loadConfig(env)).toThrow(/AUTH_MODE=oidc/);
    const oidc = { ...env, AUTH_MODE: 'oidc', OIDC_ISSUER: 'http://localhost:8080/realms/acme' };
    expect(() => loadConfig(oidc)).toThrow(/OIDC_CLIENT_SECRET/);
    expect(loadConfig({ ...oidc, OIDC_CLIENT_SECRET: secret }).MCP_SERVERS).toEqual([
      { ...server, audience: 'mcp-hr' },
    ]);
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
    expect(() => loadConfig({ ...valid, MCP_SERVERS: value })).toThrow(/MCP_SERVERS/);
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

describe('loadConfig: authentication', () => {
  const base = { DATABASE_URL: valid.DATABASE_URL, REDIS_URL: valid.REDIS_URL };
  const issuer = 'http://localhost:8080/realms/acme';

  it('defaults to OIDC and then needs an issuer', () => {
    expect(() => loadConfig(base)).toThrow(/OIDC_ISSUER: is required when AUTH_MODE=oidc/);
    expect(loadConfig({ ...base, OIDC_ISSUER: issuer })).toMatchObject({
      AUTH_MODE: 'oidc',
      OIDC_AUDIENCE: 'company-ai-api',
    });
  });

  it('allows dev mode outside production', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(loadConfig({ ...base, AUTH_MODE: 'dev', NODE_ENV }).AUTH_MODE).toBe('dev');
    }
  });

  it('REFUSES to start with AUTH_MODE=dev when NODE_ENV=production', () => {
    expect(() => loadConfig({ ...base, AUTH_MODE: 'dev', NODE_ENV: 'production' })).toThrow(
      /AUTH_MODE: AUTH_MODE=dev is not allowed when NODE_ENV=production/,
    );
    // ...even if an issuer is configured: the mode itself is the problem.
    expect(() =>
      loadConfig({ ...base, AUTH_MODE: 'dev', NODE_ENV: 'production', OIDC_ISSUER: issuer }),
    ).toThrow(/not allowed when NODE_ENV=production/);
    expect(
      loadConfig({ ...base, AUTH_MODE: 'oidc', NODE_ENV: 'production', OIDC_ISSUER: issuer })
        .AUTH_MODE,
    ).toBe('oidc');
  });

  it('rejects an unknown AUTH_MODE and a malformed issuer', () => {
    expect(() => loadConfig({ ...base, AUTH_MODE: 'none' })).toThrow(/AUTH_MODE/);
    expect(() => loadConfig({ ...base, OIDC_ISSUER: 'acme' })).toThrow(/OIDC_ISSUER/);
  });
});

describe('loadConfig: guardrails', () => {
  it('defaults to flag at 4, block at 8, and no LLM classifier', () => {
    expect(loadConfig(valid)).toMatchObject({
      GUARDRAILS_FLAG_THRESHOLD: 4,
      GUARDRAILS_BLOCK_THRESHOLD: 8,
      GUARDRAILS_LLM_CLASSIFIER: 'off',
      GUARDRAILS_CLASSIFIER_TIMEOUT_MS: 3000,
      GUARDRAILS_CLASSIFIER_MIN_CONFIDENCE: 0.8,
    });
  });

  it('turns the classifier on, and refuses any other value', () => {
    expect(
      loadConfig({ ...valid, GUARDRAILS_LLM_CLASSIFIER: 'on' }).GUARDRAILS_LLM_CLASSIFIER,
    ).toBe('on');
    expect(() => loadConfig({ ...valid, GUARDRAILS_LLM_CLASSIFIER: 'maybe' })).toThrow(
      /GUARDRAILS_LLM_CLASSIFIER/,
    );
  });

  it('a message must be flagged before it is blocked: block has to be above flag', () => {
    expect(() =>
      loadConfig({ ...valid, GUARDRAILS_FLAG_THRESHOLD: '8', GUARDRAILS_BLOCK_THRESHOLD: '8' }),
    ).toThrow(/GUARDRAILS_BLOCK_THRESHOLD: must be higher than GUARDRAILS_FLAG_THRESHOLD/);
    expect(
      loadConfig({ ...valid, GUARDRAILS_FLAG_THRESHOLD: '3', GUARDRAILS_BLOCK_THRESHOLD: '6' })
        .GUARDRAILS_BLOCK_THRESHOLD,
    ).toBe(6);
  });
});

describe('loadConfig: tracing', () => {
  it('defaults to Jaeger on localhost, content capture off', () => {
    expect(loadConfig(valid)).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
      OTEL_CAPTURE_CONTENT: 'false',
      JAEGER_UI_URL: 'http://localhost:16686',
    });
  });

  it('REFUSES OTEL_CAPTURE_CONTENT=true when NODE_ENV=production', () => {
    expect(() =>
      loadConfig({
        ...valid,
        NODE_ENV: 'production',
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: 'http://idp/realms/acme',
        OTEL_CAPTURE_CONTENT: 'true',
      }),
    ).toThrow(/OTEL_CAPTURE_CONTENT=true is not allowed/);
    expect(loadConfig({ ...valid, OTEL_CAPTURE_CONTENT: 'true' }).OTEL_CAPTURE_CONTENT).toBe(
      'true',
    );
  });

  it('rejects a malformed collector URL', () => {
    expect(() => loadConfig({ ...valid, OTEL_EXPORTER_OTLP_ENDPOINT: 'localhost:4318' })).toThrow(
      /OTEL_EXPORTER_OTLP_ENDPOINT/,
    );
  });
});

describe('loadConfig: the model lock', () => {
  it('takes every behaviour-changing default from evals/model-lock.json, and the environment still overrides', () => {
    const config = loadConfig(valid);
    const pinned = {
      ...MODEL_LOCK.models,
      ...MODEL_LOCK.router,
      ...MODEL_LOCK.cache,
      ...MODEL_LOCK.retrieval,
      SYSTEM_PROMPT_VERSION: MODEL_LOCK.prompts.SYSTEM_PROMPT_VERSION,
    };
    expect(config).toMatchObject(pinned);
    expect(Object.keys(pinned)).toHaveLength(12);
    expect(loadConfig({ ...valid, MODEL_BIG: 'other:3b' }).MODEL_BIG).toBe('other:3b');
  });
});
