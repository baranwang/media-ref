import { createTestDb } from "@media-ref/db/testing";
import { expect, onTestFinished, test } from "vite-plus/test";
import { CATALOG_MERGE_RULES_VERSION } from "../src/catalog-merge-rules-requeue.ts";
import { CONFLICT_RULE_VERSION, recordExplorationConflict } from "../src/external-id-conflict.ts";

// #524: 「魔道祖师 第二季」's conflict was resolved under rule version 2; three rule changes later the
// same conflict still wrote nothing, as the version had never been raised.
test("a conflict resolved under older merge rules is recorded again, once per version", async () => {
  const handle = await createTestDb();
  onTestFinished(() => handle.cleanup());
  const db = handle.writeDb;
  const [orphan, parent] = await db
    .insertInto("media")
    .values(
      ["魔道祖师 第二季", "魔道祖师 第一季"].map((title) => ({
        type: "tv" as const,
        baseline: "douban" as const,
        title,
        seasons: "[]",
      })),
    )
    .returning("id")
    .execute();
  const target = {
    mediaId: orphan!.id,
    other: parent!.id,
    namespace: "imdb" as const,
    nativeId: "tt9005728",
    catalogEntryPlacement: null,
  };
  const record = () =>
    db.transaction().execute((trx) =>
      recordExplorationConflict(trx, target, {
        basis: "title",
        sourceIds: { imdb: null, tvdb: null, trakt: null },
        title: "魔道祖师 第二季",
        blockReason: "disjoint_collection_positions",
        now: new Date("2026-12-21T06:12:00.000Z"),
        jobId: "job",
      }),
    );
  const alerts = () =>
    db.selectFrom("review_alerts").select(["status", "details"]).orderBy("created_at").execute();
  const resolveAll = (version: number) =>
    db
      .updateTable("review_alerts")
      .set((eb) => ({
        status: "resolved" as const,
        resolved_at: new Date("2026-12-21T07:00:00.000Z"),
        details: eb.fn("jsonb_set", [
          "details",
          eb.val("{autoMergeRuleVersion}"),
          eb.val(String(version)),
        ]) as never,
      }))
      .where("status", "=", "open")
      .execute();

  expect(CONFLICT_RULE_VERSION).toBe(CATALOG_MERGE_RULES_VERSION);
  await record();
  await resolveAll(2);
  await record();
  expect((await alerts()).map((a) => a.status)).toEqual(["resolved", "open"]);
  expect((await alerts())[1]!.details.autoMergeRuleVersion).toBe(CATALOG_MERGE_RULES_VERSION);

  // Checked and settled under the current rules: the same conflict opens nothing more.
  await resolveAll(CONFLICT_RULE_VERSION);
  await record();
  expect((await alerts()).map((a) => a.status)).toEqual(["resolved", "resolved"]);
});
