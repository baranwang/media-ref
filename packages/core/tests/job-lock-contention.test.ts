import { describe, expect, test } from "vite-plus/test";
import {
  inJobPhase,
  isLockContentionErrorMessage,
  isLockNotAvailableError,
  jobPhaseOf,
  LOCK_CONTENTION_ERROR_PREFIX,
} from "../src/index.ts";

function pgError(code: string, message = "canceling statement due to lock timeout"): Error {
  return Object.assign(new Error(message), { code });
}

describe("lock contention classification (#242)", () => {
  test("recognizes a 55P03 error, also through inJobPhase and a cause chain", async () => {
    expect(isLockNotAvailableError(pgError("55P03"))).toBe(true);

    const phased = await inJobPhase("commit", () =>
      inJobPhase("decide", () => Promise.reject(pgError("55P03"))),
    ).catch((error: unknown) => error);
    expect(isLockNotAvailableError(phased)).toBe(true);
    expect(jobPhaseOf(phased)).toBe("commit.decide");

    expect(isLockNotAvailableError(new Error("wrapped", { cause: pgError("55P03") }))).toBe(true);
  });

  test("leaves other errors alone", () => {
    expect(isLockNotAvailableError(pgError("40P01", "deadlock detected"))).toBe(false);
    expect(isLockNotAvailableError(pgError("57014", "canceling statement due to timeout"))).toBe(
      false,
    );
    // Only the SQLSTATE counts, not a message that happens to mention locks.
    expect(isLockNotAvailableError(new Error("canceling statement due to lock timeout"))).toBe(
      false,
    );
    expect(isLockNotAvailableError("55P03")).toBe(false);
    expect(isLockNotAvailableError(null)).toBe(false);

    const cyclic = new Error("cyclic") as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(isLockNotAvailableError(cyclic)).toBe(false);
  });

  test("recognizes stored lock contention messages only", () => {
    expect(
      isLockContentionErrorMessage(
        `${LOCK_CONTENTION_ERROR_PREFIX}canceling statement due to lock timeout`,
      ),
    ).toBe(true);
    // Rows recorded before the worker added the prefix.
    expect(isLockContentionErrorMessage("canceling statement due to lock timeout")).toBe(true);

    expect(isLockContentionErrorMessage(null)).toBe(false);
    expect(isLockContentionErrorMessage("youku_captcha_challenge")).toBe(false);
    expect(isLockContentionErrorMessage("canceling statement due to statement timeout")).toBe(
      false,
    );
    expect(isLockContentionErrorMessage("deadlock detected")).toBe(false);
  });
});
