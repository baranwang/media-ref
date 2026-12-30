# `@media-ref/worker`

Cloudflare Background Task Worker (`media-ref-worker`) providing the `scheduled` (cron) and `queue` (Cloudflare Queues consumer) entrypoints backed by PostgreSQL (`@media-ref/db`) and shared job-queue/fencing primitives (`@media-ref/core`).

## Entrypoints & Bindings

- `createBackgroundWorker(deps)` in [`src/worker.ts`](./src/worker.ts): constructs `{ scheduled, queue }` handlers with injectable `db`, `outbound`, `queue`, `handlers`, `config`, and clock (`now`) so tests can deterministically exercise lease expiration, duplicate queue delivery, and dispatch failures against real PostgreSQL 19.
- Default export in [`src/index.ts`](./src/index.ts): Cloudflare Worker `scheduled(controller, env, ctx)` and `queue(batch, env, ctx)` handlers binding `HYPERDRIVE_WRITE`, `JOBS_QUEUE`, and optional `HK`, cleaning up per-invocation `pg` pools via `ctx.waitUntil(...)`.
- [`cloudflare.config.ts`](./cloudflare.config.ts) enables `nodejs_compat` and declares `HYPERDRIVE_WRITE`, the `JOBS_QUEUE` producer and `media-ref-jobs` consumer, and the cron trigger.

## Environment

For local overrides, copy the entries you need from [`.dev.vars.example`](./.dev.vars.example) into `.dev.vars`. Configure resource bindings in [`cloudflare.config.ts`](./cloudflare.config.ts). The table shows the checked-in defaults before deployment overrides. Only keys declared in `cloudflare.config.ts` reach the Worker in local dev: plain variables keep their configured value, and `.dev.vars` supplies only `bindings.secret()` entries.

| Settings or bindings                                                                                                                                        | Required for                   | Code default and production configuration                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `HYPERDRIVE_WRITE`, `JOBS_QUEUE`                                                                                                                            | Background processing          | Production binds the database and queue.                                                                |
| `MAGPIE_GATEWAY_KEY`, `HK`                                                                                                                                  | Model calls and web tools      | All model calls go to magpie through `HK`; without both, model calls fail.                              |
| `AI_MODEL`                                                                                                                                                  | Optional                       | A magpie model or routing group; defaults to `group/auto`.                                              |
| `OUTBOUND_PROXY_CONFIG`                                                                                                                                     | Optional                       | Direct by default. Production routes Bilibili and Youku through `HK`.                                   |
| `TMDB_ACCESS_TOKEN`, `TMDB_API_KEY`, `TVDB_BEARER_TOKEN`, `TRAKT_CLIENT_ID`                                                                                 | Authenticated catalog requests | TMDB prefers the bearer token over the API key. TVDB and Trakt use their own credentials.               |
| `TMDB_API_BASE_URL`, `TVDB_API_BASE_URL`, `DOUBAN_API_BASE_URL`, `BANGUMI_API_BASE_URL`, `IMDB_API_BASE_URL`, `TRAKT_API_BASE_URL`, `TMDB_EXPORTS_BASE_URL` | Optional                       | Use built-in upstream endpoints by default.                                                             |
| `ENABLE_DAILY_TMDB_EXPORTS_SYNC`                                                                                                                            | Optional                       | Enabled by default. Production sets `false` to disable daily exports.                                   |
| `JOB_BATCH_SIZE`, `JOB_LEASE_DURATION_MS`                                                                                                                   | Optional                       | Default batch size 20, lease 300,000 ms.                                                                |
| `EXPLORATION_DAILY_BUDGET`, `EXPLORATION_BATCH_SIZE`                                                                                                        | Optional                       | Defaults are 100 jobs per UTC day and 10 per batch. The deploy workflow defaults to 5000 and 3.         |
| `EXPLORATION_LEASE_DURATION_MS`, `EXPLORATION_BACKOFF_SECONDS`                                                                                              | Optional                       | Default lease 900,000 ms, retry delays 1, 3, 7 and 30 days.                                             |
| `EXPLORATION_MAX_STEPS`, `EXPLORATION_MAX_DURATION_MS`, `EXPLORATION_MAX_TASK_TOKENS`, `EXPLORATION_DAILY_TOKEN_BUDGET`                                     | Optional                       | Per task, 64 steps, 300,000 ms and 2,000,000 tokens. Deploys default to 400,000,000 tokens per UTC day. |
| `REVIEW_AGENT_DAILY_BUDGET`                                                                                                                                 | Optional                       | Defaults to 0 model reviews per UTC day. Production allows 1000.                                        |
| `REVIEW_AGENT_MAX_STEPS`, `REVIEW_AGENT_MAX_DURATION_MS`, `REVIEW_AGENT_MAX_TASK_TOKENS`                                                                    | Optional                       | Defaults are 16 steps, 180,000 ms and 300,000 tokens per review.                                        |

## Commands

```bash
# Run Background Worker pipeline tests (requires local PostgreSQL 19)
vp run @media-ref/worker#test

# Verify Cloudflare Worker bundle with Wrangler (dry run)
vp run @media-ref/worker#build

# Format, lint, and type-check
vp check apps/worker
```

## Run the agents in Docker

Keep cron and the `media-ref-jobs` consumer on Cloudflare. Set the `DOCKER_AGENT_JOBS` repository variable to give Docker first claim on the listed types. The default empty
list keeps the existing Worker in charge. Cron still creates jobs and sweeps unfinished
reviews. It pauses new explorations while a due exploration waits for a Docker slot.
If no replica claims a job within 15 minutes of its due time or lease expiry, cron
can dispatch it to Cloudflare again. Keep the Worker credentials and budgets in place
for this fallback.

1. Copy [compose.yaml](./compose.yaml) and [.env.example](./.env.example) to a
   deployment directory. The default image is `ghcr.io/baranwang/media-ref-agent:latest`
   for Linux amd64 and arm64. The image runs the agents only. Use an existing
   MediaRef database with matching migrations and a single scheduler.
2. Copy `.env.example` to a private `.env` file next to `compose.yaml`. Set `DATABASE_URL`
   for the Worker runtime role, `MAGPIE_BASE_URL` for the private gateway, the gateway key
   and the catalog credentials. Keep model, token, review and time limits consistent.
3. On the Hong Kong host, also copy `compose.hk.yaml` and `agent.Caddyfile`. Set
   `DATABASE_NETWORK` and `MAGPIE_NETWORK` to the existing Docker networks. Use the
   internal Postgres address and `MAGPIE_BASE_URL=http://egress-proxy:8080`.
   Set `HK_GATEWAY_IP` to the static private IPv4 address of `egress-proxy` on that
   network. Set `HK_TAILSCALE_IP` to this host's Tailscale IPv4 address and `AGENT_PEERS` to a
   space-separated list of the replica hosts' Tailscale IPv4 addresses.
   Start with `DOCKER_AGENT_JOBS=review_agent`. Run
   `docker compose -f compose.yaml -f compose.hk.yaml up -d --wait`.
4. On each remote host use the database's Tailscale address. Set both
   `MAGPIE_BASE_URL` and `HK_EGRESS_URL` to `http://<HK_TAILSCALE_IP>:18080`.
   Set `HK_NAMESPACES=bilibili,youku`. Run `docker compose up -d --wait agent`.
   Verify reviews in the database and check the logs for `agent_job` and `agent_poll_failed`.
5. Set the repository variable to `review_agent` and deploy through the normal pipeline.
   Repeat with `review_agent,exploration` on Docker first and then Cloudflare.
   Compare queue and cron CPU time for equal periods and check completed jobs,
   retries, token use, gateway errors and the oldest due demand.

During overlap both processes may claim available jobs. PostgreSQL locks each claim.
The Worker finishes messages it already dispatched. Docker claims only due jobs and
expired leases. A new claim increments the generation, so a late result cannot overwrite
the new attempt. An interrupted model call may still cost tokens on a retry.
To roll back, restore the Worker binding first, then run `docker compose stop agent`.
The service stops polling on SIGTERM and allows active attempts to finish.

### Tune exploration

Set `EXPLORATION_CONCURRENCY` in each replica's `.env` and recreate the agent.
The default is 4. Each replica can run 1 to 8 explorations alongside 2 reviews
with its ten-connection pool. Check the slot count in the `agent_started` log.

Set the following repository variables and run the deploy workflow on main.

- `EXPLORATION_BATCH_SIZE` sets the maximum jobs per minute across all replicas
  (1 to 6, default 3). When Docker doesn't claim exploration, cron caps it at 3.
- `EXPLORATION_DAILY_BUDGET` sets the number of exploration jobs per UTC day (default 5000).
  A job covering several seasons uses one slot in the daily budget.
- `EXPLORATION_DAILY_TOKEN_BUDGET` accepts a token count or `gateway`. To delegate
  the daily limit, first verify an active limit on the Magpie key shared by the
  Worker and every replica. Set `gateway` on the Worker and in each replica's
  `.env`. Magpie controls the reset time. MediaRef still records usage and
  enforces per-task limits and the daily demand and review counts.

### Choose outbound routes

Unlisted namespaces go direct. The Hong Kong relay uses Linux host networking to
preserve the peer IP and binds only to the Tailscale address on port 18080.
It accepts the model and web tool endpoints plus Bilibili and Youku
requests from the listed peers. Keep its target list and `HK_NAMESPACES` in sync.

To enable the optional WARP proxy, run
`docker compose --profile warp up -d warp-proxy` and wait for it to become healthy.
Set `WARP_NAMESPACES=douban,360kan` for a trial and recreate the agent. Compare response
content, errors and timeouts before keeping a route. A failed proxy request uses the usual
job retry policy. Never list a namespace under both routes. WARP has no published ports.
Magpie always uses its private endpoint.

### Add a replica

Run the same image against the same database. A failed write can open a temporary
connection outside the main pool.
Keep only one cron scheduler. Replicas share the daily budgets and the gateway.
Remote hosts need private connectivity to both services. Check clock synchronization and database round-trip time before adding
a cross-region replica.

### Publish and update the image

The deploy workflow publishes `latest` and `sha-<full commit SHA>` to GHCR on main
after CI, migration and Worker deployment. Only the image job has package write
access. It uses the workflow token. The image contains Bun and the bundled agent.
Keep credentials on the host. After the first publication, set the package visibility
to public and verify an anonymous pull before starting any replicas.

To opt into automatic updates on Linux, copy [deploy/update.sh](./deploy/update.sh)
to `deploy/update.sh` under the deployment directory. Run it with Bash from cron as
a user with Docker access and `flock`. Use Docker with `docker image inspect --platform`
support. For example, in the host user's crontab use

```cron
0,30 * * * * /bin/bash /opt/stacks/media-ref-agent/deploy/update.sh
```

Offset the schedule on other hosts, for example at minutes 10 and 40, then 20 and 50.
Each host updates independently. The script skips stopped agents and compares
the image ID for the running platform so a change to build metadata alone
doesn't restart the agent.
It lets the old process drain, checks the new container's database startup and
restores the previous local image on failure. The failed image ID is skipped until a
different image arrives or you remove `.failed-image`. Check cron logs for failures.
A startup check does not verify model calls.

Set `AGENT_IMAGE=ghcr.io/baranwang/media-ref-agent@sha256:<digest>` in `.env` and
recreate the agent to pin a known release. Apply changes to Compose, relay settings
and the updater separately. For a local image, run `vp run @media-ref/worker#build-agent`
from the repository root, then `docker build -f apps/worker/Dockerfile -t media-ref-agent:dev apps/worker/dist`.

Run the deploy workflow on main after changing the repository variable
`DOCKER_AGENT_JOBS`. Clear it to restore immediate Worker claims.
