import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { writeBaseline } from './baseline.js';
import { checkGate, gateInputFromRepo } from './gate.js';
import { lockEnv, lockHash, overridesOf, parseLock, templatesHash } from './lock.js';
import { runEvals } from './run.js';
import { renderTable } from './scorecard.js';
import { PROFILES, type Profile } from './stack/behaviour.js';
import { startLocalStack } from './stack/local-stack.js';
import { loadSuites } from './suite.js';
import { keycloakTokens } from './tokens.js';

/**
 * `pnpm eval`, `pnpm eval:lock-hash`, `pnpm eval:gate`. Process entry like main.ts: it reads arguments and
 * the environment, calls the library, prints, and sets the exit code.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const run = promisify(execFile);

const USAGE = `Usage:
  pnpm eval [options]            run the suites, print the scorecard (exit 1 if any case failed)
  pnpm eval:lock-hash            print the hash of evals/model-lock.json
  pnpm eval:lock-hash --templates  print the hash to put in prompts.templatesSha256
  pnpm eval:gate [--base <ref>]  the model-change gate (see docs/LAYER-8.md)

Options for pnpm eval:
  --provider fake|ollama   fake (default): a scripted model, checks the pipeline. ollama: the real models.
  --profile good|worse     with --provider fake: which scripted behaviour (default good)
  --suite <name>           only this suite (repeatable)
  --api-url <url>          test a running API instead of starting one; needs --keycloak-issuer
  --keycloak-issuer <url>  e.g. http://localhost:8080/realms/acme (DEV realm only: password grant)
  --out <file>             also write the JSON scorecard here
  --write-baseline         file the scorecard as evals/baselines/<lock hash>.json (needs the locked values)
  --provisional            with --write-baseline and --provider fake: mark it provisional
  --judge                  ask a LOCAL Ollama (OLLAMA_URL, JUDGE_MODEL) if grounded answers are supported
Environment: EVAL_DATABASE_URL (a Postgres server; a scratch database is created next to it),
EVAL_REDIS_URL (a Redis database that may be wiped), OLLAMA_URL.`;

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

async function readLock() {
  return parseLock(await readFile(resolve(ROOT, 'evals/model-lock.json'), 'utf8'));
}

async function lockAt(ref: string): Promise<string | undefined> {
  if (/^0+$/.test(ref)) return undefined; // the "before" of a brand new branch
  try {
    const { stdout } = await run('git', ['show', `${ref}:evals/model-lock.json`], { cwd: ROOT });
    return stdout;
  } catch {
    return undefined; // the file did not exist there: the lock is being introduced
  }
}

async function gateCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { base: { type: 'string' } } });
  const input = await gateInputFromRepo({
    root: ROOT,
    baseLockText: values.base ? await lockAt(values.base) : undefined,
  });
  const result = await checkGate(input);
  for (const note of result.notes) console.log(`note: ${note}`);
  for (const error of result.errors) console.error(`GATE: ${error}`);
  console.log(result.ok ? 'model-change gate: ok' : 'model-change gate: REJECTED');
  return result.ok ? 0 : 1;
}

async function runCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      provider: { type: 'string', default: 'fake' },
      profile: { type: 'string', default: 'good' },
      suite: { type: 'string', multiple: true },
      'api-url': { type: 'string' },
      'keycloak-issuer': { type: 'string' },
      out: { type: 'string' },
      'write-baseline': { type: 'boolean', default: false },
      provisional: { type: 'boolean', default: false },
      judge: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values.provider !== 'fake' && values.provider !== 'ollama')
    fail('--provider must be fake or ollama');
  if (!PROFILES.includes(values.profile as Profile)) fail('--profile must be good or worse');
  const provider = values.provider;
  const profile = values.profile as Profile;

  const suites = await loadSuites(resolve(ROOT, 'evals/suites'));
  const only = values.suite;
  for (const name of only ?? []) {
    if (!suites.some((s) => s.name === name)) fail(`unknown suite "${name}"`);
  }
  const apiUrl = values['api-url'];
  const issuer = values['keycloak-issuer'];
  if (apiUrl && !issuer) fail('--api-url needs --keycloak-issuer (the runner needs tokens)');
  if (values['write-baseline'] && (only || apiUrl)) {
    fail('--write-baseline needs the full suites against the stack this command starts');
  }

  const lock = await readLock();
  const hash = lockHash(lock);
  const overrides = overridesOf(lock, process.env);
  const pinned = Object.keys(lockEnv(lock));
  const envForApi = Object.fromEntries(
    pinned.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
  );
  if (Object.keys(overrides).length > 0) {
    console.error(
      `note: overriding the lock: ${Object.entries(overrides)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')}`,
    );
  }

  const stack = apiUrl
    ? undefined
    : await startLocalStack({
        provider,
        profile,
        databaseUrl:
          process.env.EVAL_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres',
        redisUrl: process.env.EVAL_REDIS_URL ?? 'redis://localhost:6379/12',
        env: envForApi,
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
      lockHash: hash,
      only,
      judge: values.judge
        ? {
            ollamaUrl: process.env.OLLAMA_URL ?? 'http://localhost:11434',
            model: process.env.JUDGE_MODEL ?? lock.models.MODEL_BIG,
            docsDir: resolve(ROOT, 'infra/docs'),
          }
        : undefined,
      log: (line) => console.error(line),
    });
    if (Object.keys(overrides).length > 0) card.overrides = overrides;
    console.log(renderTable(card));
    if (values.out) {
      const file = resolve(values.out);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, `${JSON.stringify(card, null, 2)}\n`);
    }
    if (values['write-baseline']) {
      const file = await writeBaseline({
        dir: resolve(ROOT, 'evals/baselines'),
        card,
        lockHash: hash,
        overrides,
        provisional: values.provisional,
      });
      console.log(`baseline written: ${file}`);
    }
    return card.overall.passed === card.overall.total ? 0 : 1;
  } finally {
    await stack?.close();
  }
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'lock-hash') {
    console.log(
      rest.includes('--templates')
        ? await templatesHash(resolve(ROOT, 'apps/api/src/modules/prompts/templates'))
        : lockHash(await readLock()),
    );
  } else if (command === 'gate') {
    process.exitCode = await gateCommand(rest);
  } else {
    process.exitCode = await runCommand(command === 'run' ? rest : process.argv.slice(2));
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 2;
}
