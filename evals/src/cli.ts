import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runEvals } from './run.js';
import { renderTable } from './scorecard.js';
import { loadSuites } from './suite.js';
import { PROFILES, type Profile } from './stack/behaviour.js';
import { startLocalStack } from './stack/local-stack.js';
import { keycloakTokens } from './tokens.js';

/**
 * `pnpm eval`: run the suites and print the scorecard. Process entry like main.ts: it reads arguments and
 * the environment, calls the library, prints, and sets the exit code (1 when any case failed).
 */
const USAGE = `Usage: pnpm eval [options]
  --provider fake|ollama   fake (default): a scripted model, checks the pipeline. ollama: the real models.
  --profile good|worse     with --provider fake: which scripted behaviour (default good)
  --suite <name>           only this suite (repeatable)
  --api-url <url>          test a running API instead of starting one; needs --keycloak-issuer
  --keycloak-issuer <url>  e.g. http://localhost:8080/realms/acme (DEV realm only: password grant)
  --out <file>             also write the JSON scorecard here
Environment: EVAL_DATABASE_URL (a Postgres server; a scratch database is created next to it),
EVAL_REDIS_URL (a Redis database that may be wiped).`;

const { values } = parseArgs({
  options: {
    provider: { type: 'string', default: 'fake' },
    profile: { type: 'string', default: 'good' },
    suite: { type: 'string', multiple: true },
    'api-url': { type: 'string' },
    'keycloak-issuer': { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
if (values.provider !== 'fake' && values.provider !== 'ollama')
  fail('--provider must be fake or ollama');
if (!PROFILES.includes(values.profile as Profile)) fail('--profile must be good or worse');
const provider = values.provider;
const profile = values.profile as Profile;

const suites = await loadSuites(fileURLToPath(new URL('../suites', import.meta.url)));
const only = values.suite;
for (const name of only ?? []) {
  if (!suites.some((s) => s.name === name)) fail(`unknown suite "${name}"`);
}

const apiUrl = values['api-url'];
const issuer = values['keycloak-issuer'];
if (apiUrl && !issuer) fail('--api-url needs --keycloak-issuer (the runner needs tokens)');

const stack = apiUrl
  ? undefined
  : await startLocalStack({
      provider,
      profile,
      databaseUrl:
        process.env.EVAL_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres',
      redisUrl: process.env.EVAL_REDIS_URL ?? 'redis://localhost:6379/12',
    });
try {
  const card = await runEvals({
    suites,
    apiUrl: apiUrl ?? stack?.apiUrl ?? '',
    tokens: issuer
      ? keycloakTokens({ issuer })
      : (stack?.tokens ?? (() => Promise.reject(new Error('no tokens')))),
    provider,
    profile: provider === 'fake' ? profile : undefined,
    only,
    log: (line) => console.error(line),
  });
  console.log(renderTable(card));
  if (values.out) {
    const file = resolve(values.out);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(card, null, 2)}\n`);
  }
  process.exitCode = card.overall.passed === card.overall.total ? 0 : 1;
} finally {
  await stack?.close();
}
