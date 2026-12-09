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
