/**
 * First line of the error Hyperdrive raises when something outside Hyperdrive closes its TCP
 * connection to the origin database (#216, #441, #503).
 */
export const HYPERDRIVE_SEVERED_MESSAGE = "Egress connection severed outside of Hyperdrive";

export function isHyperdriveSeveredError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.split(/[\r\n]/, 1)[0] === HYPERDRIVE_SEVERED_MESSAGE
  );
}

/**
 * Runs an idempotent read, and runs it once more if it fails because Hyperdrive's connection to the
 * origin was severed. Any other error, and a second failure, is thrown as is, so the RPC
 * interceptor still logs it.
 *
 * Only for reads with no writes and no transaction. The retry needs no extra work to get a fresh
 * connection: pg's pool drops a client whose connection ended instead of handing it out again.
 */
export async function retryOnceOnHyperdriveSevered<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isHyperdriveSeveredError(error)) {
      throw error;
    }
    return await read();
  }
}
