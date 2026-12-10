/** Architecture rules from docs/PLAN.md ("Rules" 2, 3, 5). Run with `pnpm depcheck`. */
const BANNED_FOLDERS = '(^|/)(utils|helpers|common)/';

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      comment: 'Rule 3: no import cycles anywhere.',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'modules-only-via-index',
      comment:
        'Rule 2: a module may import another module only through its index.ts, never its internals.',
      severity: 'error',
      from: { path: '^(apps/[^/]+/src/modules)/([^/]+)/' },
      to: {
        path: '^$1/(?!$2/)[^/]+/',
        pathNot: '^apps/[^/]+/src/modules/[^/]+/index\\.ts$',
      },
    },
    {
      name: 'apps-are-independent',
      comment:
        'Each app is its own deployable and owns its data: an app never imports another app. They ' +
        'share only packages/ (contracts, mcp-kit). Only integration/ (black-box tests) may import apps.',
      severity: 'error',
      from: { path: '^apps/([^/]+)/' },
      to: { path: '^apps/(?!$1/)[^/]+/' },
    },
    {
      name: 'evals-are-black-box',
      comment:
        'The eval runner talks to the system over HTTP. Only evals/src/stack/ (which starts an in-process ' +
        'copy of the system to test) may import apps; nothing in apps/ or packages/ may import evals.',
      severity: 'error',
      from: { path: '^evals/', pathNot: '^evals/src/stack/' },
      to: { path: '^apps/' },
    },
    {
      name: 'nothing-imports-evals',
      comment: 'evals/ is a consumer of the system, never a dependency of it.',
      severity: 'error',
      from: { path: '^(apps|packages|integration)/' },
      // The one exception: the pinned settings the API's config defaults come from.
      to: { path: '^evals/', pathNot: '^evals/model-lock\\.json$' },
    },
    {
      name: 'packages-must-not-import-apps',
      comment: 'packages/ is the shared layer below the apps: it never imports them.',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^(apps|integration)/' },
    },
    {
      name: 'core-must-not-import-modules',
      comment:
        'Rule 3: direction is modules -> core, never the reverse. core stays free of business logic.',
      severity: 'error',
      from: { path: '^apps/[^/]+/src/core/' },
      to: { path: '^apps/[^/]+/src/(modules|app\\.ts|main\\.ts)' },
    },
    {
      name: 'modules-must-not-import-composition-root',
      comment:
        'Only main.ts starts the app and only app.ts wires modules; modules never import them.',
      severity: 'error',
      from: { path: '^apps/[^/]+/src/modules/' },
      to: { path: '^apps/[^/]+/src/(app|main)\\.ts$' },
    },
    {
      name: 'no-utils-helpers-common-import',
      comment:
        'Rule 5: no utils/, helpers/ or common/ folders. Give the code a module, or put it in core/.',
      severity: 'error',
      from: {},
      to: { path: BANNED_FOLDERS },
    },
    {
      name: 'no-utils-helpers-common-folders',
      comment: 'Rule 5, for files nothing imports yet.',
      severity: 'error',
      from: { orphan: true, path: BANNED_FOLDERS },
      to: {},
    },
    {
      name: 'no-utils-helpers-common-files',
      comment: 'Rule 5, for files that import something.',
      severity: 'error',
      from: { path: BANNED_FOLDERS },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(dist|drizzle)/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'apps/api/tsconfig.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
  },
};
