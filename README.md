# media-ref

An open database mapping media (movies and TV series) to their collection and entry IDs across video platforms and catalog sites, down to season and episode segments.

Domain terminology is defined in [`GLOSSARY.md`](./GLOSSARY.md).
Project principles are in [`CONSTITUTION.md`](./CONSTITUTION.md).

## Workspace Layout

- `proto/mediaref/v1/`: Canonical Protobuf v3 schemas for the public API (single source of truth, including the structured `MediaRef` `oneof`, generated into `packages/client/src/gen` via Buf; gitignored, see `vp run gen`).
- `proto/mediaref/internal/v1/`: Website-only RPCs (session or reviewer auth). Generated alongside the public schemas but exposed only through the workspace-only `@media-ref/client/internal` entry, never packed or published.
- `apps/api` (`@media-ref/api`): ConnectRPC Protobuf Cloudflare Worker (`api.mediaref.org`) built directly on Web Fetch API (`@connectrpc/connect` + Better Auth + Kysely).
- `apps/worker` (`@media-ref/worker`): Cloudflare cron and queue consumer for background jobs, with [Docker replicas for exploration and review](./apps/worker/README.md#run-the-agents-in-docker).
- `apps/website` (`@media-ref/website`): TanStack Start SSR website for browsing media, following exploration and change requests, and managing API keys.
- `packages/client` (`@media-ref/client`): TypeScript SDK (`@connectrpc/connect-web` + `@bufbuild/protobuf`), generated Protobuf descriptors, and pure episode-resolution / segment-validation utilities.
- `packages/db` (`@media-ref/db`): Kysely database types, PostgreSQL connection factory, TypeScript migrations, and ephemeral test DB helper.
- `packages/core` (`@media-ref/core`): Shared core services and the outbound call layer (`OutboundClient`).
- `packages/ui` (`@media-ref/ui`): Shared UI components.

## Prerequisites

- [Bun](https://bun.sh/) (see `devEngines` in `package.json`)
- [Docker](https://www.docker.com/) (for local PostgreSQL 19)

Install dependencies, then generate the files that are not in git:

```bash
bun install
vp run gen
```

`vp run gen` writes the Protobuf-ES descriptors (`packages/client/src/gen`), the OpenAPI document and MCP App card (`apps/api/src/gen`), the website route tree (`apps/website/src/routeTree.gen.ts`, by building the site) and the website's Worker types (`apps/website/.cloudflare/types`). All of them are gitignored. Each package's `test`, `build`, `dev`, `deploy` and `check` tasks regenerate what they read through `dependsOn`, so `vp run <task>` (not `bun run`) keeps them current; root `vp check` does not, so rerun `vp run gen` before it when `proto/`, `packages/mcp-app` or the routes change. The OpenAPI step calls a [Buf remote plugin](https://buf.build/community/sudorandom-connect-openapi), so it needs network access.

## Protobuf & ConnectRPC Codegen

Public APIs are defined under [`proto/mediaref/v1/`](./proto/mediaref/v1/) (`MediaService`, `BrowseService`, `ChangeRequestService`, `AssociationService`, `ApiKeyService`); website-only APIs under [`proto/mediaref/internal/v1/`](./proto/mediaref/internal/v1/) (`AccountService`, `ContributorService`, `ReviewerService`). Both are served over ConnectRPC (binary Protobuf by default, with Connect JSON and gRPC-Web interoperability). Better Auth (`/api/auth/*`) and health probes (`/health`) remain standard HTTP/JSON.

```bash
# Lint .proto schemas with Buf
vp run proto:lint

# Regenerate everything generated (see Prerequisites), including packages/client/src/gen
vp run gen
```

## Local PostgreSQL 19

Start the local PostgreSQL 19 container (defined in [`packages/db/compose.yaml`](./packages/db/compose.yaml), bound to `127.0.0.1:54329`, database `media_ref_dev`, user/password `postgres`/`postgres`):

```bash
vp run db:up
# or: docker compose -f packages/db/compose.yaml up -d
```

Stop the container:

```bash
vp run db:down
# or: docker compose -f packages/db/compose.yaml down
```

## Database Migrations

Run Kysely TypeScript migrations against the local development database:

```bash
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54329/media_ref_dev vpx packages/db/src/migrate.ts
```

Or via the workspace task:

```bash
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54329/media_ref_dev vp run db:migrate
```

## Validate the workspace

Make sure local PostgreSQL 19 is running (`vp run db:up`). Database, core, API Worker, and background Worker tests automatically create and migrate an isolated ephemeral database (`media_ref_test_<hex>`) on `TEST_DATABASE_URL` (defaulting to `postgres://postgres:postgres@127.0.0.1:54329/postgres`) and drop it during cleanup.

```bash
# Check formatting, lint and types, run all tests, then build every workspace
vp run ready

# Run tests for a single package
vp run @media-ref/client#test
vp run @media-ref/db#test
vp run @media-ref/core#test
vp run @media-ref/api#test
vp run @media-ref/worker#test
```

To point tests at a different PostgreSQL admin URL:

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54329/postgres vp run -r test
```

## Formatting, Linting, Type-Checking, and Dev Servers

```bash
# Format, lint, and type-check
vp check

# Build all packages/apps
vp run -r build

# Start website dev server (port 3000)
vp run dev

# Start API Worker locally with Wrangler
vp run @media-ref/api#dev
```
