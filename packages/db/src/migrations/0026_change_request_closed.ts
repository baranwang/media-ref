import { type Kysely, sql } from "kysely";

// `closed`: the same collection is already in effect and covers the request; not a rejection.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    alter table change_requests
      drop constraint change_requests_status_check,
      add constraint change_requests_status_check
        check (status in ('pending_evidence', 'approved', 'needs_review', 'rejected', 'closed'))
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`update change_requests set status = 'rejected' where status = 'closed'`.execute(db);
  await sql`
    alter table change_requests
      drop constraint change_requests_status_check,
      add constraint change_requests_status_check
        check (status in ('pending_evidence', 'approved', 'needs_review', 'rejected'))
  `.execute(db);
}
