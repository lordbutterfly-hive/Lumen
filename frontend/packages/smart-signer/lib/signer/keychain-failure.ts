/**
 * ★ "undefined" IN THE ERROR POPUP (2026-12-19, owner: "I'm getting notification undefined
 * on Lumen for notifications").
 *
 * `@hiveio/wax-signers-keychain` words every failure as `Keychain error: ${reply.message}`
 * and reads the signature as `reply.result.signatures`, without checking either. So "Mark
 * all as read" (and every other Keychain write) could show:
 *
 *   Keychain error: undefined                                        (reply had no message)
 *   Cannot read properties of undefined (reading 'signatures')       (reply had no result)
 *
 * Only those two are reworded. Any failure Keychain explained itself passes through as the
 * same object: its text is already right, and callers match on it (`classifyUploadFailure`).
 */
export const KEYCHAIN_NO_SIGNATURE = 'Hive Keychain returned no signature.';

export function readableKeychainFailure(error: unknown): unknown {
  if (!(error instanceof Error)) return error;

  const reply = (error as { cause?: unknown }).cause;
  if (reply && typeof reply === 'object' && 'error' in reply) {
    const { message, error: code } = reply as { message?: unknown; error?: unknown };
    if (typeof message === 'string' && message.trim()) return error;
    const why = typeof code === 'string' && code ? ` (${code})` : '';
    return new Error(`Keychain error: no reason given${why}. Check Keychain and try again.`, { cause: reply });
  }

  if (error instanceof TypeError && /signatures|iterable/.test(error.message)) {
    return new Error(KEYCHAIN_NO_SIGNATURE, { cause: error });
  }
  return error;
}
