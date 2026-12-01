import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // A film's platform page: its feature is up, or only trailers so far; null = not known (#240).
  await sql`
    alter table associations
      add column availability text
        check (availability is null or availability in ('feature', 'preview_only')),
      add column availability_checked_at timestamptz
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    alter table associations
      drop column availability_checked_at,
      drop column availability
  `.execute(db);
}
