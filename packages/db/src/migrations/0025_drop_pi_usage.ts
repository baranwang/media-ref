import { type Kysely, sql } from "kysely";

// Model usage is reported at the gateway now; the per-model totals kept for tokens.ci go.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`alter table exploration_daily_budget drop column pi_usage`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    alter table exploration_daily_budget add column pi_usage jsonb not null default '{}'
  `.execute(db);
}
