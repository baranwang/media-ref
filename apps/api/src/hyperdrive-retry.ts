/**
 * First line of the errors that mean the TCP connection between Hyperdrive and the origin database
 * was lost: closed by something outside Hyperdrive (#216, #441, #503), or lost with no further
 * reason given (#603, #606).
 */
export const HYPERDRIVE_SEVERED_MESSAGE = "Egress connection severed outside of Hyperdrive";
export const ORIGIN_CONNECTION_LOST_MESSAGE = "Connection to the origin database was lost.";

const LOST_CONNECTION_MESSAGES: ReadonlySet<string> = new Set([
  HYPERDRIVE_SEVERED_MESSAGE,
  ORIGIN_CONNECTION_LOST_MESSAGE,
]);

export function isOriginConnectionLostError(error: unknown): boolean {
  return (
    error instanceof Error && LOST_CONNECTION_MESSAGES.has(error.message.split(/[\r\n]/, 1)[0]!)
  );
}

/**
 * Runs an idempotent read, and runs it once more if it fails because Hyperdrive's connection to the
 * origin was lost. Any other error, and a second failure, is thrown as is, so the RPC interceptor
 * still logs it.
 *
 * Only for reads with no writes and no transaction: a write whose connection was lost may already
 * have been committed, so a second run could apply it twice. The retry needs no extra work to get a
 * fresh connection: pg's pool drops a client whose connection ended instead of handing it out again.
 */
export async function retryOnceOnConnectionLost<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isOriginConnectionLostError(error)) {
      throw error;
    }
    return await read();
  }
}
