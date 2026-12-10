# health

Reference module: shows the standard module shape. Reports whether the API is alive and ready.

- **Public API** (`index.ts`): `createHealthService({ checks })`, `createHealthRoutes(service)`, types.
- **Routes**:
  - `GET /health/live` is liveness: always 200 while the process serves, never touches a dependency.
    Point restart-on-failure probes here.
  - `GET /health/ready` is readiness: 200 `{status:"ok"}` or 503 `{status:"down"}` with
    `checks.<name>.{ok,latencyMs}`. No error text in the body; failures are logged at warn level
    with the request id. Each probe has a 2s timeout. Point load balancers here.
  - A check may be listed in `optional`: if only optional checks fail the status is `"degraded"`
    (HTTP 200: the API can still serve). A probe may also resolve `{ ok, detail }`; `detail` is
    shown in the body (the `mcp` check uses it for per-server status), so keep it free of secrets.
- **Depends on**: nothing. `app.ts` passes in probes (`database`, `redis`) so this module never
  imports a DB or Redis client.
- **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/health` (needs Postgres and Redis for the real-service cases).
