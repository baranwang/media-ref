import { createAdapterRegistry, createFakeOutboundClient } from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { sql } from "kysely";
import { afterEach, expect, test } from "vite-plus/test";
import { DELETED_USER_EMAIL, DELETED_USER_ID, DELETED_USER_NAME } from "../src/account-deletion.ts";
import { createApiApp } from "../src/lib.ts";
import { createRpcClients, issueApiKeyRpc, signUpUser, TEST_BASE_URL } from "./rpc-helpers.ts";

// Self-service account deletion: the account goes, its public contributions stay (ADR 0008).

const PASSWORD = "StrongPassword123!";
const handles: TestDbHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

async function setup() {
  const testDb = await createTestDb();
  handles.push(testDb);
  const outbound = createFakeOutboundClient({
    fetchExternal: (request) => {
      throw new Error(`Unexpected outbound request: ${request.url}`);
    },
  });
  const app = createApiApp({
    dbRead: testDb.readDb,
    dbWrite: testDb.writeDb,
    outbound,
    adapterRegistry: createAdapterRegistry(),
    config: {
      baseUrl: TEST_BASE_URL,
      authSecret: "test-secret-for-media-ref-account-deletion-0123456789abcdef",
    },
  });
  const user = await signUpUser(app, outbound, {
    email: "leaving@example.com",
    password: PASSWORD,
    name: "Leaving",
    verify: true,
  });
  const deleteUser = (body: Record<string, string>) =>
    app.fetch(
      new Request(`${TEST_BASE_URL}/api/auth/delete-user`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: user.cookie },
        body: JSON.stringify(body),
      }),
    );
  const userExists = async () =>
    Boolean(
      await testDb.readDb
        .selectFrom("user")
        .select("id")
        .where("id", "=", user.userId)
        .executeTakeFirst(),
    );
  return { testDb, outbound, app, user, deleteUser, userExists };
}

test("a contributor deletes their account; contributions stay public under the placeholder", async () => {
  const { testDb, outbound, app, user, deleteUser, userExists } = await setup();
  const db = testDb.writeDb;
  const key = await issueApiKeyRpc(app, user.cookie, { name: "player", canSubmit: true });
  const { id: changeRequestId } = await db
    .insertInto("change_requests")
    .values({
      status: "needs_review",
      submitter_user_id: user.userId,
      submitter_key_id: key.id,
      target_external_key: "tmdb:tv:95479",
      namespace: "bilibili",
      raw_native_id: "ss1",
      native_id: "ss1",
      segments: JSON.stringify([]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await createRpcClients(app, { cookie: user.cookie }).contributor.createChangeRequestComment({
    changeRequestId,
    content: "这个合集是第二季",
  });
  const { id: leadId } = await db
    .insertInto("leads")
    .values({
      target_external_key: "tmdb:tv:95479",
      namespace: "iqiyi",
      native_id: "a_1",
      season: null,
      variant_description: null,
      notes: null,
      reporter_user_id: user.userId,
      reporter_key_id: key.id,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const expiresAt = new Date(Date.now() + 3_600_000);
  await db
    .insertInto("verification")
    .values([
      {
        id: "code",
        identifier: "mcp-oauth:code:x",
        value: JSON.stringify({ uid: user.userId }),
        expiresAt,
      },
      {
        id: "refresh",
        identifier: "mcp-oauth:refresh:x",
        value: JSON.stringify({ k: key.id }),
        expiresAt,
      },
      { id: "used", identifier: "mcp-oauth:used:x", value: key.id, expiresAt },
      { id: "reset", identifier: "reset-password:x", value: user.userId, expiresAt },
      {
        id: "other",
        identifier: "mcp-oauth:code:y",
        value: JSON.stringify({ uid: "someone-else" }),
        expiresAt,
      },
    ])
    .execute();

  // The session was just created, so it is fresh: no password needed.
  const res = await deleteUser({});
  expect(res.status).toBe(200);

  expect(await userExists()).toBe(false);
  const left = async (table: "session" | "account" | "apikey", column: string) =>
    (
      await sql<{
        n: number;
      }>`select count(*)::int as n from ${sql.table(table)} where ${sql.ref(column)} = ${user.userId}`.execute(
        db,
      )
    ).rows[0]!.n;
  expect(await left("session", "userId")).toBe(0);
  expect(await left("account", "userId")).toBe(0);
  expect(await left("apikey", "referenceId")).toBe(0);
  expect((await db.selectFrom("verification").select("id").execute()).map((r) => r.id)).toEqual([
    "other",
  ]);

  const reader = await signUpUser(app, outbound, {
    email: "reader@example.com",
    password: PASSWORD,
    name: "Reader",
    verify: true,
  });
  const readKey = await issueApiKeyRpc(app, reader.cookie, { name: "read" });
  const rpc = createRpcClients(app, { apiKey: readKey.key });
  const cr = await rpc.changeRequest.getChangeRequest({ id: changeRequestId });
  expect(cr.changeRequest?.submitterUserId).toBe(DELETED_USER_ID);
  const comments = await rpc.changeRequest.listChangeRequestComments({ changeRequestId });
  expect(comments.comments.map((c) => [c.authorName, c.content])).toEqual([
    [DELETED_USER_NAME, "这个合集是第二季"],
  ]);
  const lead = await db
    .selectFrom("leads")
    .select("reporter_user_id")
    .where("id", "=", leadId)
    .executeTakeFirstOrThrow();
  expect(lead.reporter_user_id).toBe(DELETED_USER_ID);
});

test("deleting needs the password or a session signed in within the last 15 minutes", async () => {
  const { testDb, deleteUser, userExists, user } = await setup();
  await testDb.writeDb
    .updateTable("session")
    .set({ createdAt: new Date(Date.now() - 16 * 60_000) })
    .where("userId", "=", user.userId)
    .execute();

  const stale = await deleteUser({});
  expect(stale.status).toBe(400);
  expect(((await stale.json()) as { code: string }).code).toBe("SESSION_EXPIRED");
  const wrong = await deleteUser({ password: "not-the-password" });
  expect(wrong.status).toBe(400);
  expect(((await wrong.json()) as { code: string }).code).toBe("INVALID_PASSWORD");
  expect(await userExists()).toBe(true);

  expect((await deleteUser({ password: PASSWORD })).status).toBe(200);
  expect(await userExists()).toBe(false);
});

test("every foreign key to user is cascaded, nulled or re-attributed on deletion", async () => {
  const { testDb } = await setup();
  // A new reference to "user" must be handled in releaseAccountData, then listed here.
  const blocking = await sql<{ ref: string }>`
    select conrelid::regclass::text || '.' || a.attname as ref
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f' and c.confrelid = '"user"'::regclass and c.confdeltype not in ('c', 'n')
    order by ref
  `.execute(testDb.readDb);
  expect(blocking.rows.map((r) => r.ref)).toEqual([
    "change_request_comments.author_user_id",
    "change_requests.submitter_user_id",
    "invalidation_reports.reporter_user_id",
    "leads.reporter_user_id",
  ]);
});

test("nobody can sign up with the placeholder's email and block later deletions", async () => {
  const { app, deleteUser, userExists } = await setup();
  const res = await app.fetch(
    new Request(`${TEST_BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: DELETED_USER_EMAIL, password: PASSWORD, name: "squatter" }),
    }),
  );
  expect(res.status).toBe(400);

  expect((await deleteUser({})).status).toBe(200);
  expect(await userExists()).toBe(false);
});
