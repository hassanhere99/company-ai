# syntax=docker/dockerfile:1
# Build from the repository root:  docker build -f apps/api/Dockerfile -t company-ai/api .
# Two stages: "build" has pnpm and every dev tool; the final image has only Node, the bundle and the
# production dependencies, and runs as the unprivileged "node" user.

FROM node:22-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /repo

# Manifests first, so the dependency layer is rebuilt only when a dependency changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/mcp-hr/package.json apps/mcp-hr/
COPY apps/mcp-jira/package.json apps/mcp-jira/
COPY apps/mcp-slack/package.json apps/mcp-slack/
COPY packages/contracts/package.json packages/contracts/
COPY packages/mcp-kit/package.json packages/mcp-kit/
COPY packages/oidc/package.json packages/oidc/
COPY packages/telemetry/package.json packages/telemetry/
COPY integration/package.json integration/
COPY evals/package.json evals/
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm --filter @company-ai/api build \
 && pnpm --filter @company-ai/api deploy --prod --legacy /out

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out/node_modules ./node_modules
COPY --from=build --chown=node:node /out/package.json ./package.json
COPY --from=build --chown=node:node /out/dist ./dist
COPY --from=build --chown=node:node /out/drizzle ./drizzle
COPY --from=build --chown=node:node /repo/apps/api/src/modules/prompts/templates ./src/modules/prompts/templates
COPY --from=build --chown=node:node /repo/apps/api/src/modules/auth/rbac.yaml ./src/modules/auth/rbac.yaml
COPY --from=build --chown=node:node /repo/apps/web ./web
# The prompt templates and the RBAC file are read at startup from these paths (the config defaults are
# relative to the working directory). To run a one-off migration: docker run ... node dist/migrate.js
USER node
EXPOSE 3000
# The image has Node, so the check can be Node: no curl or wget needed.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health/live').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
