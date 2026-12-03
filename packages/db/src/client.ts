import { Kysely, PostgresDialect } from "kysely";
import { Pool, type PoolConfig } from "pg";
import type { Database } from "./schema.ts";

export type Db = Kysely<Database>;

export interface CreateDbOptions {
  max?: number;
  /**
   * Longest wait for a pooled connection: for a free slot in the pool, then for a new connection's
   * startup. Unset waits without limit.
   */
  connectionTimeoutMillis?: number;
  /**
   * Client-side cap on one query, from sending it to its result (pg's `query_timeout`). It rejects
   * a query the server never answers; the server's own `statement_timeout` still cancels a slow
   * statement. Unset waits without limit.
   */
  queryTimeoutMillis?: number;
  idleTimeoutMillis?: number;
  onError?: (error: Error) => void;
}

export function createDb(connectionString: string, options: CreateDbOptions = {}): Db {
  const { onError, queryTimeoutMillis, ...poolOptions } = options;
  const poolConfig: PoolConfig = {
    connectionString,
    ...poolOptions,
    ...(queryTimeoutMillis === undefined ? {} : { query_timeout: queryTimeoutMillis }),
  };
  const pool = new Pool(poolConfig);
  pool.on("error", (error) => {
    onError?.(error);
  });

  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });
}
