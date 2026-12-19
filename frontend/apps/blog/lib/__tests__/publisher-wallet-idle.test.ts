/**
 * The server's signing wallets must still sign after a quiet spell.
 *
 * beekeeper locks a wallet after 15 idle minutes by default and it stays locked, and the
 * publisher and the account creator each open theirs once per process. Two posts never
 * reached Hive because of it (30 Nov and 7 Dec 2026), along with one author's images.
 * Runs the real modules against a fake Hive node: random keys, nothing leaves this machine.
 */
import { createServer } from 'http';
import Module from 'module';
import type { AddressInfo } from 'net';
import { randomBytes } from 'crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha256';

let failures = 0;
function ok(label: string, pass: boolean, detail = '') {
  if (!pass) failures++;
  console.log(`  ${pass ? 'ok   ' : 'FAIL '} ${label}${!pass && detail ? ` - ${detail}` : ''}`);
}

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes: Uint8Array): string {
  let n = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  let out = '';
  for (; n > 0n; n /= 58n) out = ALPHABET[Number(n % 58n)] + out;
  return out;
}
function randomWif(): string {
  const body = new Uint8Array([0x80, ...secp256k1.utils.randomPrivateKey()]);
  return base58(new Uint8Array([...body, ...sha256(sha256(body)).slice(0, 4)]));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped dynamic ESM import in a test
const esm = new Function('p', 'return import(p)') as (p: string) => Promise<any>;

/** ts-node turns the modules' import() into require(), which these ES-only packages refuse. */
async function serveEsmToRequire(names: string[]) {
  const loaded: Record<string, unknown> = {};
  for (const name of names) loaded[name] = { __esModule: true, ...(await esm(name)) };
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) => loaded[request] ?? load(request, ...rest);
}

async function publicKeyOf(wif: string): Promise<string> {
  const { default: createBeekeeper } = await esm('@hiveio/beekeeper');
  const bk = await createBeekeeper({ inMemory: true });
  const { wallet } = await bk
    .createSession(randomBytes(8).toString('hex'))
    .createWallet('k', undefined, true);
  return wallet.importKey(wif);
}

async function main() {
  await serveEsmToRequire(['@hiveio/wax', '@hiveio/beekeeper', '@hiveio/wax-signers-beekeeper']);
  const postingWif = randomWif();
  const activeWif = randomWif();
  const keys: Record<string, string> = {
    'lumen.pub': await publicKeyOf(postingWif),
    'lumen.creator': await publicKeyOf(activeWif)
  };
  const sent: string[] = [];
  const now = Date.now;
  let idle = 0;

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const call = JSON.parse(raw);
      let result: unknown = {};
      if (call.method.endsWith('find_accounts')) {
        const name = call.params.accounts[0];
        const authority = { weight_threshold: 1, account_auths: [], key_auths: [[keys[name], 1]] };
        result = {
          accounts: [
            {
              name,
              owner: authority,
              active: authority,
              posting: authority,
              memo_key: keys[name],
              pending_claimed_accounts: 5
            }
          ]
        };
      } else if (call.method.endsWith('get_dynamic_global_properties')) {
        result = {
          head_block_number: 100000000,
          head_block_id: '05f5e100'.padEnd(40, 'a'),
          time: new Date(now() + idle).toISOString().slice(0, 19)
        };
      } else if (call.method.endsWith('broadcast_transaction')) {
        sent.push(call.params.trx.operations[0].type);
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  process.env.REACT_APP_API_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.LITE_FRONTEND_ACCOUNT_MAINNET = 'lumen.pub';
  process.env.LITE_PUBLISHER_POSTING_WIF = postingWif;
  process.env.LITE_ACCOUNT_CREATOR_ACCOUNT_MAINNET = 'lumen.creator';
  process.env.LITE_ACCOUNT_CREATOR_ACTIVE_WIF = activeWif;
  const { hiveBroadcaster, getPublisherSigner } = await import('../lite/publisher/hive-broadcaster');
  const { hiveAccountCreator } = await import('../lite/upgrade/hive-account-creator');

  const attempt = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      return '';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  const post = () =>
    hiveBroadcaster.broadcastComment({
      author: 'lumen.pub',
      permlink: `t-${sent.length}`,
      parentAuthor: 'lumen.pub',
      parentPermlink: 'root',
      title: 'Hello',
      body: 'Hello',
      jsonMetadata: '{}',
      declinePayout: false
    } as Parameters<typeof hiveBroadcaster.broadcastComment>[0]);
  const imageSignature = async () => {
    const signer = await getPublisherSigner();
    return signer.wallet.signDigest(signer.publicKey, '11'.repeat(32));
  };

  Date.now = () => now() + idle;
  try {
    for (const [label, minutes] of [
      ['right after a restart', 0],
      ['after 16 idle minutes', 16],
      ['after 30 idle days', 43200]
    ] as const) {
      idle += minutes * 60_000;
      for (const [what, fn] of [
        ['a post', post],
        ['a delete', () => hiveBroadcaster.deleteComment('lumen.pub', 'x')],
        ['an image', imageSignature],
        ['an account token claim', () => hiveAccountCreator.claimAct()]
      ] as const) {
        const error = await attempt(fn);
        ok(`${label}: ${what} is signed`, error === '', error);
      }
    }
    ok('every transaction reached the node', sent.length === 9, `${sent.length} of 9`);
  } finally {
    Date.now = now;
    server.close();
  }

  console.log(failures ? `${failures} FAIL` : 'PASS');
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
