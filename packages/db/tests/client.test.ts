import { createServer, type Server, type Socket } from "node:net";
import { sql } from "kysely";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createDb, type Db } from "../src/index.ts";
import { createTestDb, type TestDbHandle } from "../src/testing.ts";

// Accepts TCP connections and never answers, like a database or proxy that stopped responding.
async function listenSilently(): Promise<{ server: Server; sockets: Set<Socket>; url: string }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no TCP address");
  return { server, sockets, url: `postgres://postgres:postgres@127.0.0.1:${address.port}/x` };
}

describe("createDb timeouts", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  test("connectionTimeoutMillis rejects a connection whose server never answers", async () => {
    const silent = await listenSilently();
    cleanups.push(async () => {
      for (const socket of silent.sockets) socket.destroy();
      await new Promise<void>((resolve) => silent.server.close(() => resolve()));
    });
    const db: Db = createDb(silent.url, { max: 1, connectionTimeoutMillis: 200 });
    cleanups.push(() => db.destroy());

    const startedAt = Date.now();
    await expect(sql`select 1`.execute(db)).rejects.toThrow(/timeout/i);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  test("queryTimeoutMillis rejects a query that has no result in time", async () => {
    const testDb: TestDbHandle = await createTestDb({ migrate: false });
    cleanups.push(() => testDb.cleanup());
    const db = createDb(testDb.connectionString, { max: 1, queryTimeoutMillis: 200 });
    cleanups.push(() => db.destroy());

    await expect(sql`select 1 as one`.execute(db)).resolves.toMatchObject({ rows: [{ one: 1 }] });
    const startedAt = Date.now();
    await expect(sql`select pg_sleep(2)`.execute(db)).rejects.toThrow("Query read timeout");
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });
});
