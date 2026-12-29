# `@media-ref/worker`

Cloudflare Background Task Worker (`media-ref-worker`) providing the `scheduled` (cron) and `queue` (Cloudflare Queues consumer) entrypoints backed by PostgreSQL (`@media-ref/db`) and shared job-queue/fencing primitives (`@media-ref/core`).

## Entrypoints & Bindings

- `createBackgroundWorker(deps)` in [`src/worker.ts`](./src/worker.ts): constructs `{ scheduled, queue }` handlers with injectable `db`, `outbound`, `queue`, `handlers`, `config`, and clock (`now`) so tests can deterministically exercise lease expiration, duplicate queue delivery, and dispatch failures against real PostgreSQL 19.
- Default export in [`src/index.ts`](./src/index.ts): Cloudflare Worker `scheduled(controller, env, ctx)` and `queue(batch, env, ctx)` handlers binding `HYPERDRIVE_WRITE`, `JOBS_QUEUE`, and optional `HK`, cleaning up per-invocation `pg` pools via `ctx.waitUntil(...)`.
- [`cloudflare.config.ts`](./cloudflare.config.ts) enables `nodejs_compat` and declares `HYPERDRIVE_WRITE`, the `JOBS_QUEUE` producer and `media-ref-jobs` consumer, and the cron trigger.

## Environment

For local overrides, copy the entries you need from [`.dev.vars.example`](./.dev.vars.example) into `.dev.vars`. Configure resource bindings in [`cloudflare.config.ts`](./cloudflare.config.ts). The production column describes that checked-in configuration. Only keys declared in `cloudflare.config.ts` reach the Worker in local dev: plain variables keep their configured value, and `.dev.vars` supplies only `bindings.secret()` entries.

| Settings or bindings                                                                                                                                        | Required for                   | Code default and production configuration                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `HYPERDRIVE_WRITE`, `JOBS_QUEUE`                                                                                                                            | Background processing          | Production binds the database and queue.                                                                                        |
| `MAGPIE_GATEWAY_KEY`, `HK`                                                                                                                                  | Model calls and web tools      | All model calls go to magpie through `HK`; without both, model calls fail.                                                      |
| `AI_MODEL`                                                                                                                                                  | Optional                       | A magpie model or routing group; defaults to `group/auto`.                                                                      |
| `OUTBOUND_PROXY_CONFIG`                                                                                                                                     | Optional                       | Direct by default. Production routes Bilibili and Youku through `HK`.                                                           |
| `TMDB_ACCESS_TOKEN`, `TMDB_API_KEY`, `TVDB_BEARER_TOKEN`, `TRAKT_CLIENT_ID`                                                                                 | Authenticated catalog requests | TMDB prefers the bearer token over the API key. TVDB and Trakt use their own credentials.                                       |
| `TMDB_API_BASE_URL`, `TVDB_API_BASE_URL`, `DOUBAN_API_BASE_URL`, `BANGUMI_API_BASE_URL`, `IMDB_API_BASE_URL`, `TRAKT_API_BASE_URL`, `TMDB_EXPORTS_BASE_URL` | Optional                       | Use built-in upstream endpoints by default.                                                                                     |
| `ENABLE_DAILY_TMDB_EXPORTS_SYNC`                                                                                                                            | Optional                       | Enabled by default. Production sets `false` to disable daily exports.                                                           |
| `JOB_BATCH_SIZE`, `JOB_LEASE_DURATION_MS`                                                                                                                   | Optional                       | Default batch size 20, lease 300,000 ms.                                                                                        |
| `EXPLORATION_DAILY_BUDGET`, `EXPLORATION_BATCH_SIZE`                                                                                                        | Optional                       | Defaults are 100 demands per UTC day and 10 per batch. Production uses 5000 and 3.                                              |
| `EXPLORATION_LEASE_DURATION_MS`, `EXPLORATION_BACKOFF_SECONDS`                                                                                              | Optional                       | Default lease 900,000 ms, retry delays 1, 3, 7 and 30 days.                                                                     |
| `EXPLORATION_MAX_STEPS`, `EXPLORATION_MAX_DURATION_MS`, `EXPLORATION_MAX_TASK_TOKENS`, `EXPLORATION_DAILY_TOKEN_BUDGET`                                     | Optional                       | Defaults are 64 steps, 300,000 ms and 2,000,000 tokens per task, with 1,000,000,000 tokens per UTC day; production 400,000,000. |
| `REVIEW_AGENT_DAILY_BUDGET`                                                                                                                                 | Optional                       | Defaults to 0 model reviews per UTC day. Production allows 1000.                                                                |
| `REVIEW_AGENT_MAX_STEPS`, `REVIEW_AGENT_MAX_DURATION_MS`, `REVIEW_AGENT_MAX_TASK_TOKENS`                                                                    | Optional                       | Defaults are 16 steps, 180,000 ms and 300,000 tokens per review.                                                                |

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

1. Run `vp run @media-ref/worker#build-agent` at the repository root. Use the same revision
   for all containers and the Worker. On each host, copy `dist/agent.js`, `Dockerfile`,
   `compose.yaml` and `.env.example` from this directory. Preserve the `dist/` directory.
2. Copy `.env.example` to a private `.env` file next to `compose.yaml`. Set `DATABASE_URL`
   for the Worker runtime role, `MAGPIE_BASE_URL` for the private gateway, the gateway key
   and the catalog credentials. Keep model, token, review and time limits consistent.
3. On the Hong Kong host, also copy `compose.hk.yaml` and `agent.Caddyfile`. Set
   `DATABASE_NETWORK` and `MAGPIE_NETWORK` to the existing Docker networks. Use the
   internal Postgres address and `MAGPIE_BASE_URL=http://egress-proxy:8080`.
   Set `HK_TAILSCALE_IP` to this host's Tailscale IPv4 address and `AGENT_PEERS` to a
   space-separated list of the replica hosts' Tailscale IPv4 addresses.
   Start with `DOCKER_AGENT_JOBS=review_agent`. Run
   `docker compose -f compose.yaml -f compose.hk.yaml up -d --build`.
4. On each remote host use the database's Tailscale address. Set both
   `MAGPIE_BASE_URL` and `HK_EGRESS_URL` to `http://<HK_TAILSCALE_IP>:18080`.
   Set `HK_NAMESPACES=bilibili,youku`. Run `docker compose up -d --build agent`.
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

### Choose outbound routes

Unlisted namespaces go direct. The Hong Kong relay exposes only port 18080 on the
Tailscale address. It accepts the model and web tool endpoints plus Bilibili and Youku
requests from the listed peers. Keep its target list and `HK_NAMESPACES` in sync.

To enable the optional WARP proxy, run
`docker compose --profile warp up -d warp-proxy` and wait for it to become healthy.
Set `WARP_NAMESPACES=douban,360kan` for a trial and recreate the agent. Compare response
content, errors and timeouts before keeping a route. A failed proxy request uses the usual
job retry policy. Never list a namespace under both routes. WARP has no published ports.
Magpie always uses its private endpoint.

### Add a replica

Run the same image against the same database. Each replica polls with four exploration
slots and two review slots when both types are enabled. The main pool allows ten
connections per replica. A failed write can open a temporary additional connection.
Keep only one cron scheduler. Replicas share the daily budgets and the gateway.
Remote hosts need private connectivity to both services. Check clock synchronization and database round-trip time before adding
a cross-region replica.

### Update agent code after a merge

The production workflow bundles agent code at the same revision as the Worker after
migrations pass. It sends the bundle to each host in `AGENT_NODES` order over Tailscale.
Hosts compare the SHA-256 digest, skip unchanged builds, and wait for the database
startup check before continuing. A failed replacement restores the previous bundle and
stops the rollout. This updates the JavaScript only. Apply changes to the Dockerfile,
Compose, relay or receiver separately.

For initial setup, copy `deploy/receive.sh` into the deployment's `deploy/` directory.
Give the CI key only a forced command on each host. For a deployment at
`/opt/stacks/media-ref-agent`, the key entry starts with
`restrict,command="/bin/bash /opt/stacks/media-ref-agent/deploy/receive.sh"`.
Pin the hosts' SSH public keys in the GitHub Actions secret `AGENT_KNOWN_HOSTS` and
store the dedicated private key in `AGENT_SSH_KEY`. The CI node must reach the hosts
over Tailscale on port 22. Keep runtime credentials in each host's private `.env`.

Set the repository variable `AGENT_NODES` to the space-separated list of prepared
hosts. Set `DOCKER_AGENT_JOBS` to the job types already running on those hosts.
Run the deploy workflow on main to apply variable changes. Clear `DOCKER_AGENT_JOBS`
to restore Worker claims and clear `AGENT_NODES` to suspend bundle updates.
