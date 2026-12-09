import type { Db } from "@media-ref/db";
import { sql } from "kysely";
import { MCP_OAUTH_ROW_PREFIXES } from "./mcp-oauth.ts";

/** Public contributions of a deleted account are re-attributed to this row (ADR 0008). */
export const DELETED_USER_ID = "system:deleted-user";
export const DELETED_USER_NAME = "已注销用户";
// Not a valid address, so no sign-up or OAuth profile can take it before the row exists.
export const DELETED_USER_EMAIL = "system:deleted-user";

/**
 * Runs before Better Auth deletes the user row (which cascades `session` and `account`).
 * Contributions move to the placeholder user; the account's API keys (MCP grants included)
 * and its `verification` rows go. Foreign keys to `"user"` that are neither handled here nor
 * CASCADE / SET NULL make the deletion fail instead of silently keeping the link.
 */
export async function releaseAccountData(db: Db, userId: string): Promise<void> {
  if (userId.startsWith("system:")) {
    throw new Error("System users cannot be deleted");
  }
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto("user")
      .values({
        id: DELETED_USER_ID,
        name: DELETED_USER_NAME,
        email: DELETED_USER_EMAIL,
        emailVerified: false,
        image: null,
      })
      .onConflict((oc) => oc.column("id").doNothing())
      .execute();

    await trx
      .updateTable("change_requests")
      .set({ submitter_user_id: DELETED_USER_ID })
      .where("submitter_user_id", "=", userId)
      .execute();
    await trx
      .updateTable("change_request_comments")
      .set({ author_user_id: DELETED_USER_ID })
      .where("author_user_id", "=", userId)
      .execute();
    await trx
      .updateTable("leads")
      .set({ reporter_user_id: DELETED_USER_ID })
      .where("reporter_user_id", "=", userId)
      .execute();
    await trx
      .updateTable("invalidation_reports")
      .set({ reporter_user_id: DELETED_USER_ID })
      .where("reporter_user_id", "=", userId)
      .execute();

    const keyIds = (
      await trx.deleteFrom("apikey").where("referenceId", "=", userId).returning("id").execute()
    ).map((row) => row.id);

    const { code, refresh, used } = MCP_OAUTH_ROW_PREFIXES;
    // CASE keeps the jsonb casts away from rows whose value is not JSON.
    await trx
      .deleteFrom("verification")
      .where((eb) =>
        eb.or([
          // Better Auth rows such as password resets store the user id as the value.
          eb("value", "=", userId),
          eb(
            sql<string>`case when identifier like ${`${code}%`} then value::jsonb->>'uid' end`,
            "=",
            userId,
          ),
          ...(keyIds.length > 0
            ? [
                eb(
                  sql<string>`case when identifier like ${`${refresh}%`} then value::jsonb->>'k' when identifier like ${`${used}%`} then value end`,
                  "in",
                  keyIds,
                ),
              ]
            : []),
        ]),
      )
      .execute();
  });
}
