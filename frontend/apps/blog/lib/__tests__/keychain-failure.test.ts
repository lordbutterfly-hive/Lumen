/**
 * The failures below are built the way `@hiveio/wax-signers-keychain` builds them
 * (dist/index.js, `generateSignatures`): `new Error(`Keychain error: ${reply.message}`,
 * { cause: reply })`, and a bare TypeError when the reply carries no result.
 */
import { KEYCHAIN_NO_SIGNATURE, readableKeychainFailure } from '../../../../packages/smart-signer/lib/signer/keychain-failure';

let failed = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = Object.is(got, want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: got ${String(got)}, want ${String(want)}`}`);
};
const fromKeychain = (reply: { error: unknown; message?: unknown }) =>
  new Error(`Keychain error: ${reply.message}`, { cause: reply });
const textOf = (e: unknown) => (readableKeychainFailure(e) as Error).message;

check('the raw text really says undefined', fromKeychain({ error: 'locked' }).message, 'Keychain error: undefined');
check('no message: says so, with the code', textOf(fromKeychain({ error: 'locked' })), 'Keychain error: no reason given (locked). Check Keychain and try again.');
check('blank message: same', textOf(fromKeychain({ error: 'locked', message: ' ' })), 'Keychain error: no reason given (locked). Check Keychain and try again.');
check('no message and no readable code', textOf(fromKeychain({ error: {} })), 'Keychain error: no reason given. Check Keychain and try again.');
const reply = { error: 'user_cancel' };
check('the reply stays attached, so a cancel is still known as one', (readableKeychainFailure(fromKeychain(reply)) as { cause?: unknown }).cause, reply);

let noResult: unknown;
try {
  (undefined as unknown as { signatures: string[] }).signatures;
} catch (e) {
  noResult = e;
}
check('no result: says no signature came back', textOf(noResult), KEYCHAIN_NO_SIGNATURE);

const explained = fromKeychain({ error: 'user_cancel', message: 'Request was canceled by the user.' });
check('a failure Keychain explained is the same object', readableKeychainFailure(explained), explained);
const missing = new Error('Keychain is not installed');
check('"not installed" is the same object', readableKeychainFailure(missing), missing);
const otherType = new TypeError('Failed to fetch');
check('an unrelated TypeError is the same object', readableKeychainFailure(otherType), otherType);
check('a non-Error passes through', readableKeychainFailure('x'), 'x');

if (failed) process.exit(1);
