# health

Reference module: shows the standard module shape. Reports whether the API's dependencies are up.

- **Public API** (`index.ts`): `createHealthService({ checks })`, `createHealthRoutes(service)`, types.
- **Routes**: `GET /health` returns 200 `{status:"ok"}` or 503 `{status:"down"}` with per-dependency
  `ok`, `latencyMs` and `error`. Each probe has a 2s timeout.
- **Depends on**: nothing. `app.ts` passes in probes (`database`, `redis`) so this module never
  imports a DB or Redis client.
- **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/health` (needs Postgres and Redis for the real-service cases).
