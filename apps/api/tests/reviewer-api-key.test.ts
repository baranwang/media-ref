import { fromProtoApiKeyAction, proto } from "@media-ref/client";
import * as internalProto from "@media-ref/client/internal";
import { createAdapterRegistry, createFakeOutboundClient } from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createApiApp } from "../src/lib.ts";
import { createRpcClients, expectRpcError, signUpUser, TEST_BASE_URL } from "./rpc-helpers.ts";

const TEST_AUTH_SECRET = "test-secret-for-media-ref-reviewer-api-key-tests-0123456789abcdef";

function actions(perms?: proto.ApiKeyPermissions): string[] {
  return (perms?.media ?? []).map(fromProtoApiKeyAction).filter((a) => a !== undefined);
}

describe("ReviewerService with review-scoped API keys (#215)", () => {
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
      config: { baseUrl: TEST_BASE_URL, authSecret: TEST_AUTH_SECRET },
    });

    const signUp = async (name: string, role: "user" | "reviewer" | "owner") => {
      const user = await signUpUser(app, outbound, {
        email: `${name}@example.com`,
        password: "StrongPassword123!",
        name,
        verify: true,
      });
      if (role !== "user") {
        await testDb.writeDb
          .updateTable("user")
          .set({ role })
          .where("id", "=", user.userId)
          .execute();
      }
      return user;
    };

    const insertMedia = async (title: string) =>
      (
        await testDb.writeDb
          .insertInto("media")
          .values({ type: "tv", title })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    return { testDb, app, signUp, insertMedia };
  }

  test("an owner's review key can call MergeMedia; GetCurrentApiKey reports the review action", async () => {
    const { testDb, app, signUp, insertMedia } = await setup();
    const owner = await signUp("owner", "owner");

    const created = await createRpcClients(app, { cookie: owner.cookie }).account.createApiKey({
      name: "review agent",
      scopes: [internalProto.ApiKeyScope.REVIEW],
    });
    expect(created.apiKey?.canReview).toBe(true);
    expect(created.apiKey?.canSubmit).toBe(false);
    expect(actions(created.apiKey?.permissions)).toEqual(["read", "report", "review"]);

    const keyRpc = createRpcClients(app, { apiKey: created.key });
    const current = await keyRpc.apiKey.getCurrentApiKey({});
    expect(actions(current.permissions)).toContain("review");
    expect(current.role).toBe("owner");

    const listed = await keyRpc.reviewer.listReviewAlerts({});
    expect(listed.total).toBe(0);

    const source = await insertMedia("Duplicate");
    const target = await insertMedia("Canonical");
    // Bearer works the same as X-API-Key.
    const merged = await createRpcClients(app, {
      bearerToken: created.key,
    }).reviewer.mergeMedia({
      sourceMediaId: source,
      targetMediaId: target,
      reason: "verified duplicate (#215 test)",
    });
    expect(merged.sourceMediaId).toBe(source);
    expect(merged.targetMediaId).toBe(target);
    expect(merged.alreadyMerged).toBe(false);

    const row = await testDb.writeDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", source)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(target);
  });

  test("a reviewer's review key works too, and stops working once the reviewer is demoted", async () => {
    const { testDb, app, signUp } = await setup();
    const reviewer = await signUp("reviewer", "reviewer");

    const created = await createRpcClients(app, { cookie: reviewer.cookie }).account.createApiKey({
      scopes: [internalProto.ApiKeyScope.SUBMIT, internalProto.ApiKeyScope.REVIEW],
    });
    expect(actions(created.apiKey?.permissions)).toEqual(["read", "report", "submit", "review"]);

    const keyRpc = createRpcClients(app, { apiKey: created.key });
    await expect(keyRpc.reviewer.listNeedsReviewSegments({})).resolves.toBeDefined();

    await testDb.writeDb
      .updateTable("user")
      .set({ role: "user" })
      .where("id", "=", reviewer.userId)
      .execute();
    const err = await expectRpcError(keyRpc.reviewer.listNeedsReviewSegments({}));
    expect(err.status).toBe(403);
    expect(err.code).toBe("FORBIDDEN");
  });

  test("keys without the review action get 403 on MergeMedia, whoever owns them", async () => {
    const { app, signUp, insertMedia } = await setup();
    const owner = await signUp("owner", "owner");
    const user = await signUp("user", "user");
    const source = await insertMedia("A");
    const target = await insertMedia("B");

    const ownerSubmitKey = await createRpcClients(app, {
      cookie: owner.cookie,
    }).account.createApiKey({ canSubmit: true });
    const userSubmitKey = await createRpcClients(app, { cookie: user.cookie }).account.createApiKey(
      { canSubmit: true },
    );
    const userReadKey = await createRpcClients(app, { cookie: user.cookie }).account.createApiKey(
      {},
    );

    for (const key of [ownerSubmitKey.key, userSubmitKey.key, userReadKey.key]) {
      const err = await expectRpcError(
        createRpcClients(app, { apiKey: key }).reviewer.mergeMedia({
          sourceMediaId: source,
          targetMediaId: target,
        }),
      );
      expect(err.status).toBe(403);
      expect(err.code).toBe("INSUFFICIENT_PERMISSIONS");
    }

    // A key is checked on its own even when an owner session cookie rides along.
    const mixed = await expectRpcError(
      createRpcClients(app, {
        apiKey: userSubmitKey.key,
        cookie: owner.cookie,
      }).reviewer.mergeMedia({ sourceMediaId: source, targetMediaId: target }),
    );
    expect(mixed.status).toBe(403);
  });

  test("no credentials is 401; an unknown key is 401; owner-only RPCs stay session-only", async () => {
    const { app, signUp, insertMedia } = await setup();
    const owner = await signUp("owner", "owner");
    const source = await insertMedia("A");
    const target = await insertMedia("B");

    const anonymous = await expectRpcError(
      createRpcClients(app).reviewer.mergeMedia({ sourceMediaId: source, targetMediaId: target }),
    );
    expect(anonymous.status).toBe(401);
    expect(anonymous.code).toBe("UNAUTHORIZED");

    const bogus = await expectRpcError(
      createRpcClients(app, { apiKey: "mref_not-a-real-key" }).reviewer.mergeMedia({
        sourceMediaId: source,
        targetMediaId: target,
      }),
    );
    expect(bogus.status).toBe(401);
    expect(bogus.code).toBe("INVALID_API_KEY");

    const reviewKey = await createRpcClients(app, { cookie: owner.cookie }).account.createApiKey({
      scopes: [internalProto.ApiKeyScope.REVIEW],
    });
    const setRole = await expectRpcError(
      createRpcClients(app, { apiKey: reviewKey.key }).reviewer.setUserRole({
        userId: owner.userId,
        role: "user",
      }),
    );
    expect(setRole.status).toBe(401);
  });

  test("the browser session path still works for reviewers and still rejects other roles", async () => {
    const { testDb, app, signUp, insertMedia } = await setup();
    const owner = await signUp("owner", "owner");
    const user = await signUp("user", "user");
    const source = await insertMedia("A");
    const target = await insertMedia("B");

    const userErr = await expectRpcError(
      createRpcClients(app, { cookie: user.cookie }).reviewer.mergeMedia({
        sourceMediaId: source,
        targetMediaId: target,
      }),
    );
    expect(userErr.status).toBe(403);
    expect(userErr.code).toBe("FORBIDDEN");

    const merged = await createRpcClients(app, { cookie: owner.cookie }).reviewer.mergeMedia({
      sourceMediaId: source,
      targetMediaId: target,
    });
    expect(merged.targetMediaId).toBe(target);
    const row = await testDb.writeDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", source)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(target);
  });

  test("only reviewers and owners can create a review key; toggling submit keeps review", async () => {
    const { app, signUp } = await setup();
    const user = await signUp("user", "user");
    const owner = await signUp("owner", "owner");

    const userRpc = createRpcClients(app, { cookie: user.cookie });
    const denied = await expectRpcError(
      userRpc.account.createApiKey({ scopes: [internalProto.ApiKeyScope.REVIEW] }),
    );
    expect(denied.status).toBe(403);
    expect(denied.code).toBe("FORBIDDEN");
    expect((await userRpc.account.listApiKeys({})).total).toBe(0);

    const ownerRpc = createRpcClients(app, { cookie: owner.cookie });
    const created = await ownerRpc.account.createApiKey({
      scopes: [internalProto.ApiKeyScope.REVIEW],
    });
    const updated = await ownerRpc.account.updateApiKey({
      id: created.apiKey!.id,
      canSubmit: true,
    });
    expect(updated.apiKey?.canSubmit).toBe(true);
    expect(updated.apiKey?.canReview).toBe(true);
    expect(actions(updated.apiKey?.permissions)).toEqual(["read", "report", "submit", "review"]);

    const listed = await ownerRpc.account.listApiKeys({});
    expect(listed.apiKeys.map((key) => key.canReview)).toEqual([true]);
  });
});
