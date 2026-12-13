# Qubitcent v0.1 reference implementation plan

**7 December 2026 · Historical engineering plan.** This English edition consolidates repeated implementation steps and preserves the original 36 tasks and test outlines. The original at commit 1b70ec4 includes the full step-by-step text, signatures and code comments. Planned features, files, locales and commands here describe the intended scope at that date. Consult the [current README](../../../README.md) and [launch criteria](../../launch.md) for availability and operating instructions.

## Goal and sources

Build a tested TypeScript reference implementation of v0.1, a four-validator local network, a web interface and a ten-language community site with Qubitcent wallet sign-in. Read the [protocol](../../../PROTOCOL.md) and [reference design](../specs/2026-12-07-qubitcent-v01-reference-design.md) together. The [community design](../specs/2026-12-07-qubitcent-community-platform-design.md) defines Tasks 28–36 and language changes for Tasks 22–27. See the [deviation register](../../deviations.md) and [glossary](../../glossary.md). F1–F22 refer to the first audit and R numbers to reference design §20.

The core runs in Node and browsers. The node wraps it in an ABCI++-style application with a custom Tendermint engine. OpenSSL 3.5 runs in the node, noble in the browser. The second decoder is independent. The proposed framework-free HTTP community service renders pages server-side and verifies off-chain QCM-1 wallet signatures against an account policy checked by the light client.

## Original workflow and constraints

The original worker instructions specified `superpowers:subagent-driven-development` (preferred) or `superpowers:executing-plans`, task checkboxes and a local commit per task without pushing. For each test outline below, first write failing tests, observe failure, implement the interface and rerun until green. Test snippets with ellipses describe tests and require implementation.

- Use Node.js 24.18 type stripping, TypeScript 7 (`^7.0.2` for checking only), `node:test`, `@noble/hashes`, `@noble/post-quantum`, Vite and React for web, `node:sqlite` and FTS5 trigram for community. Use erasable TypeScript with `import type` and relative `.ts` suffixes. Avoid enums, namespaces and parameter properties.
- Keep `node:` imports out of core browser paths, qce-b and wallet. Expose OpenSSL solely under `@qubitcent/core/openssl`. Re-export other new core modules from `packages/core/src/index.ts` (R15). qce-b imports only noble hashes and never core. Keep file writes in CLI. Put browser logic in JSX-free `apps/web/src/lib/*.ts` for direct test imports.
- Use bigint for amounts, capped at 2^128−1 for u128 and 2^64−1 for u64. Iterate state in key-byte order independent of map insertion order (F7).
- Never fall back on verification failure. Wrong lengths or a negative verifier result return false. Later exceptions propagate as `CryptoBackendError` (F7). Return retryable local `M_BACKEND` in checkTx, REJECT and vote nil in processProposal, and halt in finalizeBlock. Use only asynchronous OpenSSL signing and verification in the node with callback APIs and `UV_THREADPOOL_SIZE=16`. Use noble for browsers and cross-checks.
- Put UI strings in catalogs, default English. The original languages were en, zh-Hans, hi, es, ar, fr, bn, pt-BR, ru and tr. Libraries return codes. CLI output, identifiers and comments use English. Community uses only Node built-ins, core and its OpenSSL entry point, wallet and UI, with no new runtime dependencies. Bundle plain TypeScript browser modules with Vite without JSX.
- Exercise real QC-SUITE-1 signing. Cache expensive fixture keys and transactions in `packages/core/test/fixtures.ts`. Use 127.0.0.1 and port 0 for network tests. Print random seeds. Set engine and node test timeouts from configuration at ≥ twice measured signing time (F17). Atomically write fixtures, blocks, state, privval state and keys by temporary file, fsync and rename (F12, F17).

## Review priorities

1. Count pending transactions when sending in quick succession or across tabs. Queue up to 16 without E_SEQ (Task 22).
2. Replay the missing state transition after a crash between block and state persistence (Task 20).
3. Display an offline state and recover after node or connection loss (Task 24).
4. Reject excess decimals, negatives, letters, u128 overflow and bad addresses with localized errors before building M (Task 26).
5. Preserve the form and prevent partial submission on cancellation or tab close during SLH-DSA signing (Task 26).
6. Explain blocked popups and show a CLI alternative (Task 32).
7. Preserve drafts and show the sign-in link on session expiry (Task 33).
8. Ensure repeated submission creates a single topic (Task 33).
9. Let the server decide sign-in expiry even with a wrong device clock (Task 29).

## Planned file layout

```text
package.json, tsconfig.json, README.md
packages/core/src/
  bytes.ts constants.ts errors.ts hash.ts merkle.ts bech32m.ts params.ts fee.ts genesis.ts policy.ts msg.ts
  crypto/{types.ts,algos.ts,suites.ts,suite-ops.ts,noble.ts,openssl.ts}
  tx/{types.ts,bodies.ts,codec.ts}
  state/{state.ts,apphash.ts,serialize.ts}
  validate.ts execute.ts invariants.ts
  consensus/{types.ts,codec.ts,validator-set.ts,verify-commit.ts,validate-block.ts}
  light/{light-client.ts,trust-root.ts}
  index.ts
packages/core/test/*.test.ts, packages/core/test/fixtures.ts
packages/qce-b/src/{decode.ts,bech32m.ts,confirm.ts,index.ts}, test/
packages/node/src/
  app/app.ts mempool/mempool.ts privval/privval.ts
  consensus/{engine.ts,vote-set.ts,evidence-pool.ts,timeouts.ts,clock.ts}
  p2p/{messages.ts,transport.ts,memory.ts,tcp.ts}
  store/{block-store.ts,state-store.ts,snapshot.ts}
  sync/block-sync.ts trust/finality.ts rpc/server.ts metrics.ts config.ts node.ts main.ts
  devnet/{init.ts,start.ts,faucet.ts,static.ts}
packages/wallet/src/{keys.ts,builder.ts,signer.ts,client.ts,amount.ts,message.ts,verified.ts,index.ts}
packages/bench/src/{bench.ts,stats.ts,report.ts,records.ts}
packages/cli/src/main.ts
apps/web/ (Vite + React, src/i18n/, src/lib/sign-handshake.ts, src/pages/SignRequest.tsx)
packages/ui/{package.json,tokens.css,locales.ts,i18n.ts}
apps/community/
  src/server/{config,http,router,headers,cookies,log,rate-limit,network,main}.ts, src/server/routes/*.ts
  src/auth/{challenge,verify-signin,chain-view,session,csrf,admin-session}.ts
  src/db/{db,migrations,accounts,sessions,forum-repo,modlog}.ts
  src/forum/{rules,service,search}.ts
  src/render/{html,layout,markdown,content,diagrams}.ts, src/render/pages/*.ts
  src/i18n/{locales,select,t}.ts, src/i18n/catalog/*.ts
  src/client/{signin-flow,signin-island,preview-island,network-island}.ts
  content/<locale>/*.md, i18n/glossary/*.json, community.config.example.json, vite.config.ts, test/
test-vectors/qce1/*.json
docs/spec/qubitcent-spec-v0.1.en.md, docs/community-deploy.md, docs/deviations.md, docs/glossary.md
docs/{architecture,getting-started,operations}.md and their .tr.md counterparts, README.tr.md
```

## Work packages

### Task 1. Workspace skeleton

**Planned files** · `package.json`, `tsconfig.json`, `packages/core/package.json`, `packages/core/src/index.ts`, `packages/core/test/smoke.test.ts`, `packages/qce-b/package.json`, `packages/node/package.json`, `packages/wallet/package.json`, `packages/bench/package.json`, `packages/cli/package.json`

Create private ESM workspaces under `packages/*` and `apps/*`. Export `./src/index.ts` for `@qubitcent/{core,qce-b,node,wallet,bench,cli}` and the separate core OpenSSL path. Use strict ES2023, NodeNext modules and resolution, noEmit, allowImportingTsExtensions, verbatimModuleSyntax, erasableSyntaxOnly, ES2023 and DOM libraries and Node types. Install `npm install -D typescript @types/node` and `npm install -w @qubitcent/core @noble/hashes @noble/post-quantum`. Root tests use `node --test --test-concurrency=4 "packages/*/test/**/*.test.ts" "apps/web/test/**/*.test.ts"` and typecheck runs `tsc -p tsconfig.json`. Add devnet:init, devnet:start, bench, vectors, web:dev and web:build. Smoke-test the cross-package import of VERSION = 0.1.0. Expect one passing test and clean types.

### Task 2. Bytes and QCE-1 reader and writer

**Planned files** · `packages/core/src/bytes.ts`, `constants.ts`, `errors.ts`, `packages/core/test/bytes.test.ts`

Use Uint8Array with hex/fromHex, concat, equal, ascii and U64_MAX/U128_MAX. Reader and Writer handle u8/u16/u32 numbers and u64/u128 bigint using big-endian DataView and two u64 halves for u128. Support raw bytes, fixed length, finish, rest, remaining, offset and end. Range errors throw RangeError. Short reads or trailing bytes throw DecodeError. QcError carries code and step. Define all six transaction type codes, five contexts and five tags from design §7–8, 16 error codes E_SIZE through E_POP in step order, QCT1, format 1, header 192 and limits 24576/49152. Run `node --test packages/core/test/bytes.test.ts`.

<details>
<summary>Original test cases</summary>

```ts
test('u128 big-endian', () => assert.equal(hex(new Writer().u128(1n).finish()), '00'.repeat(15) + '01'));
test('u64 max', () => assert.equal(hex(new Writer().u64(U64_MAX).finish()), 'ff'.repeat(8)));
test('u128 overflow throws', () => assert.throws(() => new Writer().u128(U128_MAX + 1n), RangeError));
test('reader rejects trailing bytes', () => { const r = new Reader(new Uint8Array(3)); r.u16(); assert.throws(() => r.end(), DecodeError); });
test('reader rejects short read', () => assert.throws(() => new Reader(new Uint8Array(3)).u32(), DecodeError));
test('error codes are in validation order', () => assert.deepEqual(ERROR_CODES.slice(0, 4), ['E_SIZE','E_DECODE','E_CHAIN','E_TYPE']));
```

</details>

### Task 3. Hashes and Merkle tree

**Planned files** · `packages/core/src/hash.ts`, `merkle.ts`, `packages/core/test/hash.test.ts`

Implement sha3_384, sha256 and taggedHash (SHA3-384 with ASCII tag prefix) using noble sha3 and sha2. Use RFC 6962 merkleRoot, merkleProof and verifyMerkleProof over a supplied hash function. Empty roots use h(), leaves h(0x00 ‖ data) and branches h(0x01 ‖ L ‖ R). Split at the largest power of two strictly below n. Verify by root, leaf, index, total and path.

<details>
<summary>Original test cases</summary>

```ts
test('sha3-384 abc', () => assert.equal(hex(sha3_384(ascii('abc'))), 'ec01498288516fc926459f58e2c6ad8df9b473cb0fc08c2596da7cf0e49be4b298d88cea927ac7f539f1edf228376d25'));
test('sha256 empty', () => assert.equal(hex(sha256()), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'));
test('merkle proof verifies for every index of 7 leaves', ...);
test('merkle proof fails for wrong leaf', ...);
test('merkle root of one leaf is h(0x00||leaf)', ...);
```

</details>

### Task 4. Bech32m addresses

**Planned files** · `packages/core/src/bech32m.ts`, `packages/core/test/bech32m.test.ts`

Use BIP-350 constant 0x2bc830a3 and 90-character ceiling. encodeAddress accepts tqc or qc and a 48-byte account ID, otherwise RangeError for length. decodeAddress optionally checks the expected prefix. AddressError distinguishes CHECKSUM, HRP, LENGTH, CHARSET and MIXED_CASE. Test valid A1LQFN3A, a1lqfn3a and abcdef1l7aum6echk45nj3s0wdvt2fg8x9yrzpqzd3ryx alongside old checksums, mixed case and missing prefixes.

<details>
<summary>Original test cases</summary>

```ts
test('BIP-350 valid bech32m strings decode', ...);
test('BIP-350 invalid strings are rejected', ...);
test('tqc address is 87 chars, qc is 86', ...);
test('single character typo is caught', ...);
test('wrong hrp rejected when expected', ...);
```

</details>

### Task 5. OpenSSL and noble signature backends

**Planned files** · `packages/core/src/crypto/types.ts`, `algos.ts`, `noble.ts`, `openssl.ts`, `packages/core/test/crypto-backends.test.ts`

Expose async keygen, keyFromSecret, sign and verify on CryptoBackend. Public/signature/portable-secret lengths for ml-dsa-65, ml-dsa-87, slh-dsa-sha2-192s and slh-dsa-sha2-192f are respectively 1952/3309/32, 2592/4627/32, 48/16224/96 and 48/35664/96. Use ML-DSA seed-only PKCS#8 because JWK priv import failed in OpenSSL 3.5.7. Use the 20-byte SLH-DSA PKCS#8 prefix plus 96 secret bytes, and SPKI plus raw public keys. Compare fixed prefixes to fresh DER. Extract SLH-DSA public key from sk[48..96], retain the 32-byte ML-DSA seed and expand before noble signing. Cache KeyObjects by secret digest. Backend errors include backend, algorithm and cause. Support verifyImpl injection for tests only. Cross-check 1,000 single-byte ML-DSA mutations, 200 SLH mutations, random keys, context separation and injected errors. Reuse a key and signature per algorithm/backend in before hooks given about 3.7 s vs 0.6 s for 192s (R17–R19, F7).

<details>
<summary>Original test cases</summary>

```ts
test('sizes match FIPS 204/205', ...);
test('openssl signature verifies with noble and vice versa', ...);
test('same secret gives same public key on both backends', ...);
test('ctx separates signatures', ...);
test('verify returns false on truncated signature', ...);
test('openssl and noble agree on 1,000 mutated signatures', ...);
test('random public keys of the right length verify false on both backends', ...);
test('a backend failure after the length checks throws CryptoBackendError', ...);
```

</details>

### Task 6. Suites, registry and dual signatures

**Planned files** · `packages/core/src/crypto/suites.ts`, `suite-ops.ts`, `packages/core/test/suites.test.ts`

Use design §6. QC_SUITE_1 has policy/bundle/weight 2002/19535/200000. QC_SUITE_T2 uses 2642/20853/220000. SuiteRegistry exposes get and statusAt using activation and optional deprecation heights. Activate both at 1 on devnet, only Suite 1 on testnet. suiteKeygen calls keygen independently twice. suiteSign returns sigA and sigB. suiteVerify checks A before B, short-circuits on E_SIG_A, returns E_SIG_B or OK and propagates operational errors like consVerify. consKeyOf returns 2000 bytes and consSign returns 19533.

<details>
<summary>Original test cases</summary>

```ts
test('dual signature verifies', ...);
test('tampered sigA fails as E_SIG_A and B is not checked', ...);
test('tampered sigB fails as E_SIG_B', ...);
test('registry status by height', ...);
test('cons key is 2000 bytes and cons signature 19533 bytes', ...);
test('backend error in suiteVerify propagates as CryptoBackendError, not E_SIG_A', ...);
```

</details>

### Task 7. Policies, account IDs and PoP messages

**Planned files** · `packages/core/src/policy.ts`, `packages/core/test/policy.test.ts`

Implement encodePolicy, readPolicy (DecodeError on unknown suite), policyHash, accountIdOf, policyEquals, policyPopMessage, consKeyHash, consKeyPopMessage and validatorAddress with the exact encodings, tags and sizes from design §7–8. Check policy hash against an independent computation.

<details>
<summary>Original test cases</summary>

```ts
test('enc(P) is 2002 bytes for QC-SUITE-1', ...);
test('policy_hash is SHA3-384 of tag and enc(P)', ...);
test('same keys give different account ids on different chains', ...);
test('pop messages are 196 and 152 bytes', ...);
```

</details>

### Task 8. Transaction types and QCE-1

**Planned files** · `packages/core/src/tx/types.ts`, `bodies.ts`, `codec.ts`, `packages/core/test/tx-codec.test.ts`, `packages/core/test/fixtures.ts`

Implement design §8, with TxHeader, type-specific TxBody (including opaque UNKNOWN raw bytes), Witness and DecodedTx (header, body, witness, m, bytes, txId, wtxId). Expose encodeBody, encodeM with fixed magic and version, encodeWitness, encodeTx, decodeTx, peekTxType at bytes 54–55, maxTxBytes, txIdOf, wtxIdOf and txTypeName. Structural errors including standalone decodeWitness failure map to E_DECODE at step 2. Reuse that parser for transactions and QCM-1. Generate a versioned getFixture with chain ID, keys for two accounts and signed examples once. Cache atomically in `packages/core/test/.fixtures.json` across concurrent tests and ignore `.fixtures*.json` in Git (R10, F17).

<details>
<summary>Original test cases</summary>

```ts
test('header is 192 bytes', ...);
test('transfer is 19792 bytes, 21794 with reveal', ...);
test('policy rotate suite1->suite1 is 41263 bytes', ...);
test('decode(encode(tx)) round-trips every type', ...);
test('trailing byte is E_DECODE', ...);
test('body_len mismatch is E_DECODE', ...);
test('reveal_flag 0x02 is E_DECODE', ...);
test('unknown suite_id is E_DECODE', ...);
test('decodeWitness alone: 19536 bytes, 21538 with reveal; trailing byte is E_DECODE', ...);
test('unknown tx_type decodes as UNKNOWN body', ...);
test('tx_id ignores witness; wtx_id does not', ...);
test('normal transfer is 98.7% signature bytes', ...);
```

</details>

### Task 9. Chain parameters, fees and genesis

**Planned files** · `packages/core/src/params.ts`, `fee.ts`, `genesis.ts`, `packages/core/test/fee-genesis.test.ts`

Implement ChainParams and DEFAULT_PARAMS per design §9–10, with 4,194,304 block bytes, 14,400 expiry lookahead, 21-day unbonding and evidence age, 14-day trust, 500 bps slashing, 100-block window, 5000 bps signing minimum, 600,000 ms jail, 10,000 QC minimum, 100 validators and 10^8 power reduction. Keep mempool policy local (F6). paramsToJson/paramsFromJson use decimal strings for bigints. writtenAccountsOf, txWeight and txFee follow §10(a–c), counting the witness suite once. A 21,110-byte T2 transfer to an existing recipient weighs 541100.

Canonicalize the RFC 8785 subset with sorted keys and no whitespace. Accept safe integers, strings, booleans, null, arrays and objects. Reject floats with TypeError. Genesis includes chainName, networkProfile, addressHrp, genesisTimeMs, params, genesisSupply, reserve, accounts with hex policy and balance, and validators with operatorPolicy, consKey and selfBond. Hash canonical UTF-8 with SHA3-384, then derive IDs in genesisAccountIds and genesisValidators (R2). Accounts start without policies and reveal P0 on first spend despite initial exposure of genesis public keys. checkGenesisSupply throws RangeError unless balances + self-bonds + reserve equals supply (F18).

<details>
<summary>Original test cases</summary>

```ts
test('transfer to existing account weighs 507920', ...);
test('transfer to new account weighs 1007920', ...);
test('self-transfer writes one account and weighs 457920', ...);
test('verify weight counts the witness suite once', ...);
test('mempool limits are not chain params', ...);
test('canonical json sorts keys and has no spaces', () => assert.equal(canonicalJson({ b: 1, a: [true, null, 'x'] }), '{"a":[true,null,"x"],"b":1}'));
test('canonical json rejects floats', ...);
test('chain id changes when any genesis field changes', ...);
test('checkGenesisSupply rejects balances + bonds + reserve that differ from the supply', ...);
```

</details>

### Task 10. Ledger state and AppHash

**Planned files** · `packages/core/src/state/state.ts`, `apphash.ts`, `serialize.ts`, `packages/core/test/state.test.ts`

LedgerState tracks accounts, validators, unbonding, consKeyOwners (including old addresses after rotation), globals, lastHeight and lastBlockTimeMs. Expose clone, account, validator, supplyLeft and supplyRight. Sort stateLeaves by key bytes and hash design §10(f) leaves with SHA3-384 Merkle. Preserve exact big-endian layouts.

| Key | Value |
| --- | --- |
| `acct/` ‖ account_id(48) | u128 balance ‖ u64 sequence ‖ u32 policyEpoch ‖ u8 policy flag ‖ [enc(P)] ‖ u64 createdHeight |
| `val/` ‖ operator(48) | consKey(2000) ‖ u32 keyEpoch ‖ u8 pending flag ‖ [consKey(2000) ‖ u64 effectiveHeight] ‖ u128 bond ‖ u64 jailedUntilMs ‖ u8 tombstoned ‖ u64 createdHeight ‖ u16 n ‖ n × u64 missedHeights ascending |
| `unb/` ‖ operator(48) ‖ u64 completionTimeMs ‖ u32 seq | u128 amount ‖ u64 creationHeight |
| `glob/` | u128 genesisSupply ‖ u128 reserve ‖ u128 feePool ‖ u128 minted ‖ u128 burned |
| `ckey/` ‖ consKeyHash(48) | operator(48) ‖ validator address(20) |

Use a sequence starting at zero to distinguish simultaneous unbonds. Expose appHashOf, accountProof and verifyAccountProof using key, value, index, total and hex path. Return null for a mismatched account key, decoding failure or invalid path. The proof does not authenticate total (R16). Round-trip JSON with serializeState/deserializeState.

<details>
<summary>Original test cases</summary>

```ts
test('app hash does not depend on insertion order', ...);
test('account proof verifies and fails after a balance change', ...);
test('verifyAccountProof rejects a proof for another account', ...);
test('leaf bytes follow the binding encoding', ...);
test('two unbonds with the same operator and completion time get distinct leaves', ...);
test('clone is independent', ...);
test('serialize round-trips and keeps app hash', ...);
```

</details>

### Task 11. Deterministic 13-step validation

**Planned files** · `packages/core/src/validate.ts`, `packages/core/test/validate.test.ts`

validateTx takes state, height, chain ID, suite registry, parameters, backend and optional SigCache (default capacity 20,000). Return the first failure from design §9 with code, step, message and optional decoded transaction. On success include transaction, policy, suite, fee, weight, debit (fee plus body debit), recipientIsNew and signature and PoP results. Allow self-transfer. Cache by witness ID plus tx or epoch-bound pop suffix (R43). Never catch or cache CryptoBackendError (F7). Apply each type's exact §10(d) checks in E_BODY → E_OVERFLOW → E_POP order, skipping recipient overflow on self-transfer (F8). Expose staticCheck for steps 1–4 for decoder comparison.

<details>
<summary>Original test cases</summary>

```ts
test('E_SIZE: 24577-byte transfer', ...);              test('E_DECODE: truncated', ...);
test('E_CHAIN: other chain id', ...);                   test('E_TYPE: type 0x0099', ...);
test('E_EXPIRED: expiry below height and above h+14400', ...);
test('E_NOACCT', ...);  test('E_POLICY: reveal on revealed account; wrong epoch; P0 hash mismatch', ...);
test('E_SEQ', ...);  test('E_FEE: max_fee below fee', ...);  test('E_BALANCE: amount+fee above balance', ...);
test('E_SUITE: witness suite differs from policy; rotate to DEPRECATED suite', ...);
test('DEPRECATED suite still spends and rotates out to an ACTIVE suite', ...);
test('E_SIG_A and E_SIG_B', ...);  test('E_BODY: zero amount', ...);
test('E_OVERFLOW: recipient balance would exceed u128', ...);  test('E_POP: wrong pop', ...);
test('first failing step wins: bad chain and bad sig gives E_CHAIN', ...);
test('sig cache prevents second verification of same wtx_id', ...);
test('step 13 sub-order and codes match the binding table', ...);
test('self-transfer is valid and charges only the fee', ...);
test('backend error propagates as CryptoBackendError and is not cached', ...);
test('excess max_fee is not charged', ...);
```

</details>

### Task 12. Block execution and invariants I1–I8

**Planned files** · `packages/core/src/execute.ts`, `invariants.ts`, `packages/core/test/execute.test.ts`, `packages/core/test/acceptance.test.ts`

executeBlock leaves its input unchanged. Apply the historical order of lifting expired jails, maturing unbonds, processing duplicate-vote evidence, activating pending keys, validating and applying transactions, counting downtime, emitting validator set differences, checking invariants and computing AppHash. The [8 December decisions](../../deviations.md) subsequently placed evidence before coincident maturity. Include evidence up to 21 days old, 5% burning and permanent exclusion, including slashing unbonds started after the offense. Reset missed heights on jailing. Count keyEpoch from zero. Filter activeSet by tombstone, jail, minimum bond and positive integer power. Sort by descending power, break ties by operator bytes and cap at maxValidators. Use pendingKey when generating updates to remove old power and activate new power at H+2. Promote the key in state at the start of H+2 (F14).

Return state, results with txId/code/fee/weight, validator updates, appHash, events and invariant report. Emit transfer, account creation, policy reveal/rotation, validator creation, bond, unbond start/completion, slash, tombstone, jail, unjail and key rotation events. Record signed and total power data, misbehavior and timestamps. Trace each transaction's sender, type, status, signatures, PoP, suites and status, sequence, before/after sequence, epoch, balance and policy change. Aggregate minted, burned, slashed, fees and opened accounts. Include height, checks and violation IDs and details in reports (F10).

- I1 requires a successful dual-signed transaction from each account losing balance or changing policy.
- I2 requires each successful sequence to match the prior value and increment once, with unique sender/sequence pairs.
- I3 bounds balances, bonds, unbonding and globals to u128. I4 checks both sides of the supply equation.
- I6 requires both signatures and a matching ACTIVE or DEPRECATED suite. I8 requires both signatures, verified PoP and an epoch increment on successful rotation.
- Apply structural I5, consensus/replay I7, engine I9 and RPC/wallet I10 as in design §14. Run `node --test packages/core/test/execute.test.ts packages/core/test/acceptance.test.ts`.

<details>
<summary>Original test cases</summary>

```ts
test('transfer to unknown address creates account without policy', ...);
test('first spend reveals policy and stores it', ...);
test('rotation increments epoch and old keys can no longer spend', ...);
test('validator create bonds, appears in updates', ...);
test('unbond completes after 21 days of block time', ...);
test('double vote evidence slashes 5% burned and tombstones', ...);
test('evidence older than 21 days is ignored', ...);
test('validator missing >50% of last 100 blocks is jailed 600s then returns', ...);
test('key rotation takes effect two blocks later', ...);
test('self-transfer conserves supply', ...);
test('two unbonds in one block produce distinct leaves', ...);
test('jailing resets the missed counter; power is floor(bond / 1e8) and zero power leaves the set', ...);
test('each runtime invariant reports an injected violation', ...);
test('I5: changing chain, account, type or policy in M invalidates both signatures', ...);
test('AT-1 spend needs both A and B', ...);
test('AT-2 replay and cross-chain are rejected', ...);
test('AT-4 rotation needs old A∧B and new PoP', ...);
test('AT-7 supply equation holds over 40 random blocks', ...);
test('AT-13 overflow and negative attempts are rejected', ...);
test('AT-15 unknown suite and malformed signatures never take a weaker path', ...);
```

</details>

### Task 13. Independent qce-b decoder and vectors (WP04, AT-3)

**Planned files** · `packages/qce-b/src/decode.ts`, `bech32m.ts`, `confirm.ts`, `index.ts`, `packages/core/src/vectors.ts`, `test-vectors/qce1/*.json`, `packages/qce-b/test/decode.test.ts`, `packages/core/test/vectors.test.ts`

Use a one-pass table-driven DataView parser with caller-provided suite lengths per vector profile, independent Bech32m and a declared noble hashes dependency (F9, F21). decodeB supports optional chain ID and returns fields or E_SIZE/E_DECODE/E_CHAIN/E_TYPE with steps 1–4. Report type code/name, hex chain/account/policy and transaction IDs, epoch, decimal sequence/expiry/max fee, body strings, suite, reveal and size. confirmationView compares network details and shows network, type, recipient and amount where applicable, max fee, expiry and a digest of the first eight tx_id bytes in groups of four. Return an error on network mismatch.

Keep generateVectors independent of fixtures with explicit chain ID, registry, backend and keys. Each vector includes name, profile, hex and either IDs and fields or code and step. Store the suite table with each file. Add CLI vectors check and vectors gen. checkVectors reads without writing and reports failures. `npm run vectors` must pass on a fresh checkout. `npm run vectors:gen` changes files because signatures are randomized (F5).

<details>
<summary>Original test cases</summary>

```ts
test('every vector gives the same result in core and qce-b', ...);
test('non-canonical encodings are rejected by both', ...);
test('qce-b does not import core', ...);
test('browser-safe packages do not import node: modules', ...);
test('confirmation view reads fields from M bytes', ...);
test('confirmation view refuses another network', ...);
test('T2 vector is E_DECODE in the testnet profile in both decoders', ...);
test('checkVectors fails when one byte of a vector file changes', ...);
```

</details>

### Task 14. Consensus types and commit verification

**Planned files** · `packages/core/src/consensus/types.ts`, `codec.ts`, `validator-set.ts`, `verify-commit.ts`, `validate-block.ts`, `packages/core/test/consensus-core.test.ts`

Encode/decode Header, Block, Vote, Proposal, Commit and Evidence. Use SHA-256 for encoded headers, a SHA-256 Merkle root over hashed transactions, and commitHash, evidenceHash and resultsHash. Commit flags 1/2/3 mean ABSENT/COMMIT/NIL. Vote sign bytes = u8 type ‖ chainId ‖ u64 height ‖ u32 round ‖ u8 nilFlag ‖ blockId(32) ‖ u64 time. Proposal bytes = 0x20 ‖ chainId ‖ u64 height ‖ u32 round ‖ i32 polRound ‖ blockId ‖ u64 time. Genesis lastBlockId is 32 zero bytes. AppHash has 48 bytes and proposer address 20.

ValidatorSet handles power, hashes, lookups, proposer selection, immutable CometBFT priority advance, updates and JSON. verifyCommit requires > 2/3, never counting the same address twice. verifyCommitTrusting uses ≥ 1/3 by address. Return signed and total power plus a failure reason. bftTime is power-weighted median. validateBlock returns the first failed rule in design §11, including full encoded size, historical evidence membership, genesis time and null previous commit and validator set at height 1. Reuse checkLightBlock to compare chain, height, header hash to commit block ID, current and next set hashes. Return the first mismatch or null (F1).

<details>
<summary>Original test cases</summary>

```ts
test('vote sign bytes bind chain id', ...);
test('3 of 4 equal validators commit, 2 of 4 do not', ...);
test('commit with a forged signature does not count that power', ...);
test('proposer frequency follows power', ...);
test('header hash changes when any field changes', ...);
test('bft time is the power-weighted median', ...);
test('block round-trips through codec', ...);
test('validateBlock rejects wrong appHash / validatorsHash / nextValidatorsHash / time / proposer', ...);
test('validateBlock rejects a lastCommit without +2/3 and fabricated evidence', ...);
test('validateBlock rejects a block above maxBlockBytes counting lastCommit and evidence', ...);
test('commit listing a validator twice counts its power once', ...);
```

</details>

### Task 15. Light client and trust root (AT-8)

**Planned files** · `packages/core/src/light/light-client.ts`, `trust-root.ts`, `packages/core/test/light.test.ts`

Use providers identified by ID returning a header, commit, validator set and next set at height or latest. agreeTrustRoot requires two distinct matching height/hash sources by default and a header no older than 14 days. LightClient receives chain, backend, trust period, clock, primary and witnesses. Implement init, verifyTo and status (UNTRUSTED, TRUSTED, EXPIRED, HALTED). Apply checkLightBlock at every height, linked next-set hash for adjacent updates, ≥ 1/3 trusted power for skips and > 2/3 new power. Enforce trust period, increasing time, default 10,000 ms drift and witness agreement. Halt on conflict. An empty witness list means UNTRUSTED/NO_WITNESS and verification fails (F2, U7). Test a real four-validator, six-block chain.

<details>
<summary>Original test cases</summary>

```ts
test('AT-8 no trust root means UNTRUSTED', ...);
test('AT-8 one source is not enough', ...);
test('AT-8 disagreeing sources are rejected', ...);
test('AT-8 trust root older than 14 days is rejected', ...);
test('sequential verification across a validator change', ...);
test('skipping verification with 1/3 overlap', ...);
test('conflicting header from witness halts', ...);
test('light client rejects a substituted validator set', ...);
test('light client rejects a commit for a different header', ...);
test('no witness means UNTRUSTED with NO_WITNESS', ...);
test('header beyond the allowed clock drift is rejected', ...);
```

</details>

### Task 16. ABCI++-style application

**Planned files** · `packages/node/src/app/app.ts`, `packages/node/src/store/snapshot.ts`, `packages/node/test/app.test.ts`

Expose QubitcentApp initChain, info, checkTx (NEW/RECHECK), prepareProposal, processProposal, finalizeBlock, commit, query (account, validators, params, supply), snapshot import/export, state and halt notifications. Check state includes the last commit and pending entries, reset after commit. Return IDs, status, code and applicable sender, sequence, fee, message and step. Pass lastCommit and misbehavior with block requests (R45). Compute transaction budget after header, lastCommit and evidence. Reject imported snapshots whose recomputed AppHash differs from the trusted hash. Strict invariant failures raise HaltError and notify listeners. On backend error return M_BACKEND without caching or striking peers, reject proposals and vote nil without evidence, or halt on finalization with BACKEND (F6, F7).

<details>
<summary>Original test cases</summary>

```ts
test('prepareProposal drops invalid txs and respects maxBytes', ...);
test('processProposal rejects a block with one invalid tx', ...);
test('checkTx chains sequences of pending txs', ...);
test('strict mode halts on supply violation', ...);
test('snapshot import rejects wrong app hash', ...);
test('backend error during finalizeBlock halts the node instead of marking the tx invalid', ...);
test('backend error in checkTx returns M_BACKEND and in processProposal REJECT', ...);
```

</details>

### Task 17. Mempool

**Planned files** · `packages/node/src/mempool/mempool.ts`, `packages/node/test/mempool.test.ts`

Use local NodeConfig.mempool limits of 16 pending per account, 5,000 transactions, 64 MiB, three invalid signatures per 600,000 ms and 600,000 ms ban. Exclude from chain ID. Support add, reap, update, has, size, pendingFor, bad peer and transaction events. Return M_ACCOUNT_LIMIT, E_SEQ on gaps, M_FULL or M_PEER_BANNED. A pending tx_id repeated with identical M, including a fresh witness, returns successful M_DUPLICATE and original IDs without CheckTx (F6, F13). Apply R46 and R67 for ordering and commit serialization.

<details>
<summary>Original test cases</summary>

```ts
test('17th pending tx returns M_ACCOUNT_LIMIT, not a ledger code', ...);
test('sequence gap is rejected', ...);
test('oversize transfer is E_SIZE before decoding', ...);
test('expired txs are evicted after update', ...);
test('same wtx_id is not verified twice', ...);
test('duplicate submission returns the original txId', ...);
test('full mempool returns M_FULL', ...);
test('peer exceeding invalid signature threshold is reported', ...);
```

</details>

### Task 18. Validator signer and double-sign protection

**Planned files** · `packages/node/src/privval/privval.ts`, `packages/node/test/privval.test.ts`

Store suite 1 hex skA, skB and consKey across `priv_validator_key.json` and numbered key files. FilePrivVal supports open, addKeyFile, consKeys, signVote, signProposal, close and handover. Atomically add the new key without taking the signer lock before submitting rotate-key. Rescan files when the requested key is absent, then fail with NO_KEY if still unavailable (F14).

Persist height, round, step (1 proposal, 2 prevote, 3 precommit), signBytesHex and signatureHex atomically in `privval_state.json` before releasing a signature. Create `privval.lock` exclusively (wx) with PID, hostname and time. Recover and log only a dead same-host PID (ESRCH from process.kill(pid, 0)). Otherwise return LOCKED. The historic manual unlock design warned before removing a lock (F11, R68). Takeover needs a handover record and preserves its signing boundary.

<details>
<summary>Original test cases</summary>

```ts
test('refuses to sign lower height/round/step', ...);
test('same sign bytes return the stored signature', ...);
test('conflicting vote at same HRS is refused', ...);
test('second open with lock held fails', ...);
test('takeover from handover keeps the HRS floor', ...);
test('stale lock from a dead pid on this host is reclaimed', ...);
test('restart after a hard kill (no close) succeeds and does not double-sign', ...);
test('signs with the key matching the requested consKey and refuses an unknown one', ...);
```

</details>

### Task 19. Tendermint engine, vote sets and evidence pool (AT-6)

**Planned files** · `packages/node/src/consensus/engine.ts`, `vote-set.ts`, `evidence-pool.ts`, `timeouts.ts`, `clock.ts`, `packages/node/src/p2p/messages.ts`, `transport.ts`, `memory.ts`, `packages/node/src/store/block-store.ts`, `packages/node/src/metrics.ts`, `packages/node/test/engine.test.ts`

Encode a u8 tag followed by binary payload for TX, PROPOSAL with block, VOTE, STATUS with height/round/step, BLOCK_REQUEST by height, BLOCK_RESPONSE with block and commit or EVIDENCE. Transport exposes ID, broadcast, directed send, sized message callback, peers and disconnect. InMemoryNetwork supports join, setDown and filters to deliver, drop or delay. Provide system and manual clocks with now, timers, cancellation and controlled advancement (F4).

Metrics observes sign_ms, verify_ms, block_interval_ms and process_proposal_ms, counts events, summarizes n/p50/p95/p99/max and records height, txs, bytes, commitSigBytes and intervalMs per block (F21). BlockStore supports memory or atomic disk save/load, height, base and prune. StoredBlock includes block, commit, current and next sets and results for light blocks and lastResultsHash (R5, R28). VoteSet identifies additions, duplicates and conflicts, distinguishes block/nil/no quorum and supports two-thirds-any, one-third-any and commit assembly.

Use proposal, prevote and precommit initial/delta timeouts in ms of 3000/500, 1000/500 and 1000/500, commit 4000, continuous empty blocks off, idle interval 60000. Expose engine start/stop, validatorsAt, block/step/evidence/halt events and height/round/step/lock/validRound/proposer/vote state. Use optional privval, metrics and clock. Steps run NEW_HEIGHT → PROPOSE → PREVOTE → PRECOMMIT → COMMIT. Apply design §11 and R69–R70. Bind locks and POL to annotated Algorithm 1 lines (F4). Validate using app info, previous stored results or empty results at height 1, proposer advanced by round and historical sets. Ignore invalid proposals and out-of-set or wrong-height votes. Verify dual signatures and addresses before VoteSet.add. Enforce I9 and use the requested height's signer key across rotation (F14). Immediately propose a proof block when AppHash changes (F2). Set test timeouts to at least twice measured signing latency (F17).

<details>
<summary>Original test cases</summary>

```ts
test('4 validators commit 3 heights with dual-signed votes', ...);
test('one validator down still commits', ...);
test('two validators down makes no progress', ...);
test('AT-6 no prevote for a block that was not received', ...);
test('AT-6 invalid block gets nil prevotes', ...);
test('double vote produces evidence that slashes in a later block', ...);
test('empty blocks are not produced without txs until the interval', ...);
test('a block that changes state is followed by a proof block without waiting for txs', ...);
test('block with wrong appHash gets nil prevotes from honest nodes', ...);
test('proposal signed by a non-proposer is ignored', ...);
test('vote with a forged signature is not counted', ...);
test('votes from non-validators or for another height are ignored', ...);
test('locked validator does not prevote a different block without a newer POL', ...);
test('block with validRound is re-proposed and committed', ...);
test('equivocating proposer cannot produce two commits at one height', ...);
test('round advances on propose timeout', ...);
test('validator keeps signing across a key rotation at the H+2 boundary', ...);
```

</details>

### Task 20. Persistence, TCP, sync, RPC and node

**Planned files** · `packages/node/src/p2p/tcp.ts`, `store/state-store.ts`, `sync/block-sync.ts`, `rpc/server.ts`, `config.ts`, `node.ts`, `main.ts`, `packages/node/test/node.test.ts`

TcpTransport listens with ID, port, peers and chain ID, tracks bytes in/out by type and closes on chain mismatch. Frame as u32 length ‖ message. Reject > 8 MiB before reading the body and reconnect every 2 s (F12). StateStore atomically saves state, AppHash, height and snapshots. Write blocks first. Explicitly reject corrupt or truncated files, halt on STATE_AHEAD, compare loaded AppHash to H+1 when available and finalize missing blocks on restart.

NodeConfig includes home, moniker, P2P/RPC ports, peers, validator/archive flags, snapshot interval, stateSync, mempool, trust sources or manual source/height/hash, engine and optional faucet key directory. NodeStatus includes chainIdHex, chainName, moniker, height, round, step, appHashHex, latestBlockTimeMs, catchingUp, peers, mempool txs/bytes, finality state and reason, invariants ok/violated and version. Default unverified/NO_TRUST_ROOT until Task 21. Use `node packages/node/src/main.ts --home <dir>`, default 127.0.0.1, OpenSSL only and graceful IPC shutdown (F7, F11, F17, F21).

- Provide JSON RPC with local origins. GET /status, /blocks?from=&limit= (≤100), /block/:h, /commit/:h, /light/:h, /tx/:id, /account/:addr?prove=1, /validators, /mempool, /metrics, /invariants, /genesis, /trust-root/:h and /snapshot/latest. Serve header and commit as QCE-1 hex plus validators and nextValidators via ValidatorSet.toJSON() on /light. Return committed height H, nullable account, nextSequence including pending entries and optional proof verified against header H+1.
- POST /tx reads binary up to 128 KiB. Return HTTP 413 and close above that. Step 1 rejects transactions above 48 KiB with E_SIZE. Ledger failures return 400 with code, step and message. Map M_ACCOUNT_LIMIT to 429, M_FULL and M_BACKEND to 503, M_DUPLICATE to 200 with the original ID. GET /events streams block, step, tx and finality via SSE.

<details>
<summary>Original test cases</summary>

```ts
test('restart after crash between block and state save replays the block', ...);
test('node B catches up from node A over TCP and verifies every commit', ...);
test('rpc: post tx, get status, get account with proof', ...);
test('rpc rejects malformed tx with the error code', ...);
test('oversized frame closes the connection without allocating', ...);
test('POST /tx above 48 KiB returns E_SIZE', ...);
test('truncated state file is detected on load', ...);
test('AppHash and validator updates are identical after state save/load and replay', ...);
test('local mempool codes map to HTTP 429 and 503', ...);
test('account proof at H verifies against header H+1', ...);
```

</details>

### Task 21. Finality, snapshot sync and pruning (I10)

**Planned files** · `packages/node/src/trust/finality.ts`, `packages/node/src/node.ts`, `packages/node/test/finality.test.ts`

FinalityTracker uses chain, backend, trust period, sources or manual records and an injected JSON fetcher. Expose refresh with store and time plus current. Only this tracker supplies status finality (final/unverified/halted, reason required for nonfinal states, optional height/hash/sources/ageMs trust root). The plan called for `--state-sync` to obtain the latest snapshot, verify H+1 via the light client, import it and finish via block sync. It also proposed pruning nonarchive blocks older than 21 days. The decision register describes the checkpoint dependency before automatic pruning.

<details>
<summary>Original test cases</summary>

```ts
test('two agreeing sources give final', ...);
test('single source gives unverified with reason', ...);
test('disagreeing sources give unverified', ...);
test('conflicting commits at the same height halt the node', ...);
test('state-synced node has the same app hash as the source', ...);
test('pruning keeps 21 days of blocks', ...);
```

</details>

### Task 22. Wallet library, CLI, devnet and faucet

**Planned files** · `packages/wallet/src/keys.ts`, `builder.ts`, `signer.ts`, `client.ts`, `amount.ts`, `index.ts`, `packages/node/src/devnet/init.ts`, `start.ts`, `faucet.ts`, `static.ts`, `packages/cli/src/main.ts`, `packages/wallet/test/wallet.test.ts`, `packages/node/test/devnet.test.ts`

Generate separate suite keys (default QC_SUITE_1) and two JSON v2 qubitcent-key-backup parts with part A/B, suiteId, algorithm, secret and public keys, policy hash and epoch, original account ID, address, chain ID, network name and creation time. Derive public keys from secrets on restore (PUBLIC_KEY_MISMATCH), require matching account/chain/policy fields (PARTS_MISMATCH), look up by saved account ID even after rotation and warn on OTHER_CHAIN, POLICY_CHANGED and ACCOUNT_NOT_FOUND (F3). The historical format included plaintext secret fields and is unsuitable for real funds.

Parse up to eight decimals within unsigned u128, returning EMPTY, FORMAT, NEGATIVE, TOO_MANY_DECIMALS or OVERFLOW. Use a decimal point without grouping in all languages. buildTx takes chain, account, policy, epoch, sequence, expiry, maximum fee and body, returning M and header. Estimate fees by parameters, body, suite, new recipient and reveal. Verify both signatures locally before returning signed bytes or raise SELF_CHECK_FAILED. NodeClient handles status, accounts and proofs, submit, tx lookup, waitForTx, nextSequence, genesis and light blocks. Lock per account through sequence lookup, signing and submission using an exclusive CLI lock under locks/ or browser navigator.locks. Recover stale CLI locks as for privval. After timeout check the transaction ID and avoid re-signing a committed or pending transaction (F13).

- devnetInit uses design §10 allocations with checkGenesisSupply, validator keys, operator and faucet wallets, P2P 26656+10i, RPC 26657+10i and two other nodes as trust sources. Task 30 adds community configuration.
- devnetStart forks IPC children. The design proposed a loopback POST /faucet accepting an address, serializing requests and issuing 1,000 tQC once per address and IP per ten minutes. Serve static web on 8080 with /config.json and /measurements/latest.json. On Ctrl+C or stop, send shutdown and terminate stragglers after 10 s.
- Planned qc commands cover devnet init/start, node start --home, wallet new/address/balance/send/rotate/restore/validator-create/bond/unbond/rotate-key/decode, privval handover/takeover/unlock, bench, vectors gen/check and Task 28 message sign/verify. Use English errors from codes. Unless --yes is present, show qce-b confirmationView decoded from M and request confirmation. Label balances final or unverified with reason. Save and confirm both new backups before rotation. Write validator keys via FilePrivVal.addKeyFile before submitting rotation (F3, F14, F22).

<details>
<summary>Original test cases</summary>

```ts
test('keys come from separate entropy and two separate backup files', ...);
test('restore rejects mismatched A and B backups', ...);
test('parseAmount rejects too many decimals, negatives, letters, u128 overflow', ...);
test('nextSequence counts pending mempool txs', ...);
test('devnet init writes a genesis whose chain id every node agrees on', ...);
test('genesis balances + bonds + faucet + reserve equal the declared supply', ...);
test('backup files carry account id and chain id', ...);
test('restore after rotation finds the same account', ...);
test('restore rejects a backup whose publicKeyHex does not match its secret key', ...);
test('signTx refuses to return a signature that does not verify', ...);
test('estimateFee equals the node fee for every tx type and suite', ...);
test('concurrent sends from two wallet instances get consecutive sequences', ...);
test('resubmitting the same M returns the original txId', ...);
test('concurrent faucet requests are served with consecutive sequences', ...);
test('CLI send without --yes shows the decoded M and asks for confirmation', ...);
test('devnet stop shuts nodes down over IPC and releases privval locks', ...);
test('devnet smoke: transfer via CLI is committed within 30 s', ...);
```

</details>

### Task 23. WP06 benchmarks and §19 records

**Planned files** · `packages/bench/src/bench.ts`, `stats.ts`, `report.ts`, `records.ts`, `packages/bench/test/bench.test.ts`

Use nearest-rank percentiles and report n, mean, p50, p95, p99, min and max. Run selected iterations, backends, algorithms and commit sizes. Shared qubitcent-bench/1 records include creation time, node/browser environment, commit, dependencies, hardware (CPU, cores, RAM, OS), raw results, summaries, thresholds, limits, optional T0 approver/date and deviation. Prefix every note with “T0 not approved” when approval is absent. Reproduce all seven specification thresholds by ID with metric, environment, threshold, value, verdict (PASS/FAIL/PROJECTION/NOT_MEASURED) and note. Store English text and render localized labels by ID.

Verify 100 commit signatures on one core for row 3 using synchronous crypto.verify in a child with UV_THREADPOOL_SIZE=1, reporting threadpool 1 and mode sync. Use MB = 10^6 bytes. Document rows 4–6 formulas in code and Markdown for projectBandwidthMbit, projectCommitData (19,533 signature bytes by default, MB/block and GB/day) and projectLightClientMB = lightBlocks × (header + validators × (19533 + 2000 + 40)) / 10^6. State the 14-day skipping assumption of one light block per day (F16). Write dated per-machine JSON and English Markdown in measurements. Run `npm run bench -- --iterations 30`.

<details>
<summary>Original test cases</summary>

```ts
test('percentile nearest-rank', () => assert.equal(percentile([1,2,3,4,5,6,7,8,9,10], 95), 10));
test('projection matches spec table', ...);
test('hardware wallet row is NOT_MEASURED', ...);
test('record contains commit, dependencies, hardware, raw, p95/p99, limits', ...);
test('bench record contains all §19 fields and the T0 status', ...);
test('single-core verify uses one thread', ...);
```

</details>

### Task 24. Web foundation and overview

**Planned files** · `apps/web/`, `package.json`, `@qubitcent/web`, `dev`, `build`, `index.html`, `vite.config.ts`, `src/main.tsx`, `src/app/App.tsx`, `src/app/routes.tsx`, `src/design/components/*`, `src/i18n/{select.ts,catalog/en.ts,catalog/tr.ts}`, `src/lib/api.ts`, `src/lib/live.ts`, `src/lib/format.ts`, `src/pages/Overview.tsx`, `packages/ui/{package.json,tokens.css,locales.ts,i18n.ts}`, `tsconfig.json`, `include`, `apps/web/src/**/*`, `packages/ui/**/*.ts`, `"jsx": "react-jsx"`, `apps/web/test/live.test.ts`, `apps/web/test/i18n.test.ts`, `packages/ui/test/ui.test.ts`

Use Vite, React, TypeScript, shared UI tokens and logical CSS. The original plan specified formsemble and screenshot review. Include web TSX and UI in typecheck with react-jsx. Verify React type resolution first with an empty App and check `npm run web:build` (U6, F21). Load nodes by name and RPC, optional faucet, chainName and hrp from /config.json. ConnectionStore accepts fetch and EventSource overrides, reports connecting/online/offline, rotates nodes and backs off from 2 to 30 s. Display live height, round and step per validator, latest 20 blocks, SVG charts of block interval and commit signature data, I10 finality, invariants and mempool.

Keep shared UI browser-safe. Original ALL_LOCALES order follows global constraints, Arabic RTL only. Match case-insensitive exact tags first. Map zh, zh-CN, zh-SG and zh-Hans variants to zh-Hans, exclude zh-TW/HK/MO and zh-Hant, map pt variants to pt-BR and otherwise use primary subtags subject to availability. Use Intl.PluralRules with zero/one/two/few/many and mandatory other fallback. Format n with Intl.NumberFormat, throw RangeError on missing substitutions and expose placeholdersOf. Select language by ?lang=, qc_lang storage, navigator.languages and English fallback. Persist choice and set HTML lang/dir. Derive Messages from English and start with English and Turkish.

<details>
<summary>Original test cases</summary>

```ts
test('connection store goes offline and recovers', ...);
test('matchLocale maps zh, pt and region tags and refuses traditional Chinese', ...);
test('web locale comes from ?lang, then qc_lang, then navigator.languages, then en', ...);
test('format fills placeholders and picks plural forms with Intl.PluralRules', ...);
test('tr web catalog has every en key with the same placeholders', ...);
```

</details>

### Task 25. Explorer

**Planned files** · `apps/web/src/pages/Blocks.tsx`, `Block.tsx`, `Tx.tsx`, `Account.tsx`, `src/components/SearchBar.tsx`, `src/lib/decode-view.ts`, `apps/web/test/search.test.ts`

classifyQuery distinguishes a 96-hex transaction ID, decimal height, Bech32m address with expected prefix or invalid input. Map AddressError and UNRECOGNIZED to catalog strings. Decode raw transaction fields with qce-b and display byte distribution for header, body, sigA, sigB and reveal.

<details>
<summary>Original test cases</summary>

```ts
test('classifyQuery recognises heights, tx ids and addresses', ...);
test('address with typo is invalid with errorCode CHECKSUM', ...);
```

</details>

### Task 26. Wallet pages

**Planned files** · `apps/web/src/pages/Wallet.tsx`, `Send.tsx`, `Receive.tsx`, `Rotate.tsx`, `Vault.tsx`, `apps/web/src/lib/wallet-store.ts`, `send-flow.ts`, `light.ts`, `apps/web/src/workers/sign.worker.ts`, `packages/wallet/src/verified.ts`, `apps/web/test/send-flow.test.ts`, `apps/web/test/amount.test.ts`, `packages/wallet/test/verified.test.ts`

The original proposal used noble browser keys and IndexedDB with testnet warnings. Require separate A/B downloads and confirmations before opening. Run editing → review → signingA → signingB → submitting → done or failed. Cancellation during signing returns to review without submission. Compare qce-b confirmationView decoded from M against the form. Hold navigator.locks.request with a qc-send: prefix plus account ID through sequence, signing and submission. Inject the lock API for tests (F13).

verifiedAccount returns final account, height and header time only with proof for the requested acct/ key against light-client-verified AppHash in H+1. Wait at most 15 s. If H+1 is missing and H has the unchanged matching root, use H. Otherwise report NO_PROOF, including unsupported absence proofs. Distinguish NO_TRUST_ROOT, NO_WITNESS, STALE_TRUST, BAD_PROOF and RPC_ERROR. Build verifiedBalance on this result. Use one primary and at least one witness from config. Lock payment acceptance and explain missing trust (F2, U7).

Rotate only after both replacement backups with the original ID are saved and confirmed separately. Mark previous backups superseded after finality. Restore via Task 22. On chain ID change warn of reset and hide balance. Mark expired pending transactions and offer re-signing with the same sequence. In vault mode device A exports M and digest, device B independently decodes and shows that digest, returning sigB (F3, F22).

<details>
<summary>Original test cases</summary>

```ts
test('send flow cancel during signing never submits', ...);
test('send flow stops when decoded M disagrees with the form', ...);
test('parseAmount rejects with its error codes', ...);  test('address field shows the localized checksum error', ...);
test('verifiedAccount: no trust root, missing account, a proof for another account or against another root stay unverified with their reason', ...);
test('receive screen is locked without trust root', ...);
test('verifiedBalance is unverified when primary and witness disagree', ...);
test('rotate flow does not sign before both new backups are confirmed', ...);
test('two send flows on one account run one after another under the lock', ...);
test('wallet detects a different chain id after devnet re-init', ...);
test('expired pending tx is shown and offers re-signing with the same sequence', ...);
```

</details>

### Task 27. Validator and measurement pages

**Planned files** · `apps/web/src/pages/Validators.tsx`, `Measure.tsx`, `apps/web/src/workers/bench.worker.ts`, `apps/web/test/bench-page.test.ts`

Show power, bond, active/jailed/tombstoned status, unbonding queue and penalties. Benchmark N browser dual signatures in noble, display p50/p95/p99, device and localized verdict (PASS at p95 ≤ 3,000 ms). Export Task 23 browser JSON. Read the latest node record or display that none exists. Show projections for 32/64/100 validators (F16, F21).

<details>
<summary>Original test cases</summary>

```ts
test('device verdict uses the 3 s p95 threshold', ...);
test('web measurement exports the same record schema', ...);
```

</details>

### Task 28. QCM-1 off-chain messages, signatures and CLI

**Planned files** · `packages/core/src/msg.ts`, `packages/wallet/src/message.ts`, `packages/core/src/index.ts`, `packages/wallet/src/index.ts`, `packages/cli/src/main.ts`, `packages/core/test/msg.test.ts`, `packages/wallet/test/message.test.ts`, `packages/cli/test/message.test.ts`

Follow community design §8.1. QCM1 version 1, purpose SIGN_IN = 1, maximum 512 bytes, total 154 + n. Include chain ID, account ID, u32-length origin, nonce, issuedAtMs and expiresAtMs. Require 8–255 ASCII bytes for canonical lowercase HTTPS origin with optional port, or HTTP only for 127.0.0.1 or localhost with explicit port. Disallow path, query, fragment, user information and ports outside 1–65535. Require issuedAtMs < expiresAtMs ≤ issuedAtMs + 600000. Use RangeError on encode and DecodeError on decode. Sign with CTX.msg and return witness bytes via Task 8.

The planned `qc message sign <M-hex> [--out signin.qcw] [--yes]` loads wallet keys, decodes M, displays origin, account and expiry and requests y unless --yes. Write hex witness. The corresponding `qc message verify <M-hex> <witness-file> [--policy <hex>]` checks structure, signatures and revealed P0 account binding offline, returning OK or a code.

<details>
<summary>Original test cases</summary>

```ts
test('qcm round-trips; 175 bytes for origin http://127.0.0.1:8090', ...);
test('qcm rejects trailing byte, wrong magic, purpose 2, origin with path, non-ASCII origin, origin over 255, window over 10 min, expires before issued', ...);
test('isValidOrigin accepts https hosts and local http only', ...);
test('message witness is 19536 bytes, 21538 with reveal', ...);
test('sign-in signature never verifies as a tx signature', ...);
test('qc message sign shows the origin and needs confirmation; --yes writes the witness file', ...);
```

</details>

### Task 29. Wallet signature requests at #/sign

**Planned files** · `apps/web/src/lib/sign-handshake.ts`, `apps/web/src/pages/SignRequest.tsx`, `apps/web/src/app/routes.tsx`, `apps/web/src/workers/sign.worker.ts`, `packages/node/src/devnet/static.ts`, `apps/web/test/sign-handshake.test.ts`, `packages/node/test/devnet-static.test.ts`

createHandshake accepts chain ID, address/account pairs, opener, signer and clock. Expose start, onMessage, approveConnect, approveSign, reject and state. Track waiting, connect-request, connected, review, signing, done and rejected (USER, ORIGIN_MISMATCH, WRONG_CHAIN, WRONG_ACCOUNT, DECODE). Only the empty qc:ready v1 notice targets *. Bind source and origin from the first qc:connect and ignore later mismatches or unknown types. Reply only to the bound origin. If M.origin differs from event origin, reject without signing.

Restrict the worker to CTX.tx and CTX.msg. Show validity duration as expiresAtMs − issuedAtMs. The server decides expiry despite incorrect device clocks (G5′). Without accounts show creation and disable approval. The client-side #/sign route needs the devnet static server to omit Cross-Origin-Opener-Policy same-origin throughout. Review appearance using formsemble and screenshots.

<details>
<summary>Original test cases</summary>

```ts
test('connect then sign posts the witness only to the connecting origin', ...);
test('messages from another origin or window are ignored', ...);
test('message origin differing from the event origin is ORIGIN_MISMATCH and never signs', ...);
test('wrong chain or another account is rejected without signing', ...);
test('a wrong device clock does not block signing', ...);
test('ready message carries no address before the user approves connect', ...);
test('static server sends no COOP same-origin', ...);
```

</details>

### Task 30. Community server foundation

**Planned files** · `apps/community/package.json`, `apps/community/community.config.example.json`, `apps/community/src/server/{config.ts,http.ts,router.ts,headers.ts,cookies.ts,log.ts,main.ts}`, `apps/community/src/render/{html.ts,layout.ts}`, `apps/community/src/i18n/{locales.ts,select.ts,t.ts,catalog/en.ts,catalog/tr.ts}`, `package.json`, `community:start`, `packages/node/src/devnet/init.ts`, `packages/node/src/devnet/start.ts`, `apps/community/test/{config,http,html,i18n}.test.ts`

CommunityConfig includes publicOrigin, listen host and port, dataDir, genesisPath, hrp, RPCs and trust sources, trust limits, wallet/explorer URLs, admin addresses, channel links, security contact, operator name/contact, English default and trustProxy. Reject invalid origins, fewer than two RPCs or two trust sources and wrong-prefix admin addresses via ConfigError(field). Default to 14 trust days, 600000 ms sign-in header age and trustProxy false. Use shared locale matching and catalog formatting through t and tn. Select available catalogs by qc_lang cookie, quality-ranked Accept-Language and English fallback. Use Intl for dates and relative times. Keep technical values in Latin digits via formatAmount and bigint.toString().

Escape every interpolation except SafeHtml and arrays thereof. Allow trustedHtml only in render code. Apply community design §9 headers throughout with Cross-Origin-Opener-Policy same-origin-allow-popups and exact CSP.

```text
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'
```

Redirect / to /{locale}/ with 302. Unknown locale prefixes return 404. The language endpoint sets a one-year qc_lang cookie with SameSite=Lax and Path=/, then 303 to same-site paths beginning with one slash. Return 400 for others. Health JSON includes rpc, trustRoot and later db. Layout includes lang/dir, navigation, script-free language links, testnet notice, configured channels, AI translation disclosure, hreflang and English x-default. Support system light/dark, WCAG 2.2 AA contrast, visible keyboard focus and local system fonts.

Hide stack traces. Pair 500 pages with log request IDs. Log time, level, requestId, path, status and durationMs without IP. Only when trustProxy is enabled take the last X-Forwarded-For value for in-memory rate limits. The planned devnet writes community.config.json for 127.0.0.1:8090, RPC ports 26657+10i, trust sources, wallet on 8080 and operator admin address. Start community with devnet, back up and reset its database on a new chain (§14), and check `npm run community:start`.

<details>
<summary>Original test cases</summary>

```ts
test('config rejects one trust source, an origin with a path and an admin with the wrong hrp', ...);
test('root redirects by cookie, then Accept-Language, then en', ...);
test('every response carries the exact CSP and security headers', ...);
test('html escapes interpolations and passes SafeHtml through', ...);
test('trustedHtml is called only inside src/render', ...);
test('every catalog has every en key with the same placeholders', ...);
test('plural messages cover Intl.PluralRules categories of each available locale', ...);
test('set-lang redirects only to same-site paths', ...);
test('healthz reports rpc unreachable when no node answers', ...);
test('log lines carry no IP address', ...);
test('server errors carry a request id and no stack trace', ...);
```

</details>

### Task 31. Storage, forum, search and Markdown

**Planned files** · `apps/community/src/db/{db.ts,migrations.ts,accounts.ts,sessions.ts,forum-repo.ts,modlog.ts}`, `apps/community/src/forum/{rules.ts,service.ts,search.ts}`, `apps/community/src/server/rate-limit.ts`, `apps/community/src/render/markdown.ts`, `package.json`, `community:backup`, `community:reset`, `apps/community/test/{db,forum,search,markdown,rate-limit}.test.ts`, `apps/community/test/xss-corpus.json`

Use node:sqlite with WAL, foreign keys, repeatable sequential user_version migrations and first-open chain binding. Reject another chain with ChainMismatchError. Use VACUUM INTO for backup, including before reset. Include metadata, address-keyed accounts with unique case-insensitive display names, biography, locale, roles, membership and sanction/deletion fields, hashed sessions with CSRF and expiry, nonce challenges, topics with category, language, kind, proposal and moderation flags, posts with edits and purge status, votes, reports, moderation log, form tokens, timestamps and trigram posts_fts.

Count Unicode code points. Titles 8–120, bodies 1–20,000, NFC names 3–32 limited to Unicode letters/numbers, space, dot, underscore and hyphen. Reserve admin, mod, moderator, qubitcent and system. Limit bio to 280 and report note to 500. Categories are announcements (staff topics only), general, proposals, testnet, validators and research. Proposals move from draft to discussion then accepted, rejected or withdrawn. Report reasons are spam, harassment, off_topic, illegal and other.

Use one SQL transaction per action and separate permission and rule errors. Support creation, replies, author edits within 60 minutes with timestamp, voting/unvoting, reporting, hiding/showing posts, locking/unlocking, pinning/unpinning, moving, proposal status, suspensions from one hour to 30 days, bans, unbans and report closure. Restrict roles and irreversible purge to admins. Log all moderation without purged contents. Export or delete accounts with optional body wipe. Keep tombstones and sanctions on re-entry. Defer deletion of hidden or reported bodies until report closure (§13).

Use quoted FTS5 phrases from three code points, optional language and limit. For two points use LIKE over the latest 5,000 visible posts, at most 50 results and 10 searches/minute. Reject one with SEARCH_TOO_SHORT. Apply §9 token buckets with retryAfterMs. Escape Markdown before rendering the allowed subset. Allow only HTTP(S) links with nofollow ugc noopener noreferrer. Render mismatched URL labels as plain text. Replace U+202A–U+202E and U+2066–U+2069 in URLs and labels with U+FFFD. Wrap user content with dir=auto.

<details>
<summary>Original test cases</summary>

```ts
test('migrations run twice without change', ...);
test('a database bound to one chain refuses another chain id', ...);
test('member cannot moderate, moderator cannot assign roles, only admin purges', ...);
test('suspended account cannot write; banned account is marked for sign-in refusal', ...);
test('author edits only within 60 minutes and the edit is marked', ...);
test('proposal status moves only along draft → discussion → accepted|rejected|withdrawn', ...);
test('delete keeps a tombstone; signing in again keeps the suspension; bodies under open report survive', ...);
test('export has profile, topics, posts, votes and reports', ...);
test('search finds 3+ character text in zh, hi, ar, ru, tr, en and the 2-character 签名; 1 character is refused', ...);
test('xss corpus of at least 30 payloads renders no script, event handler, javascript: or data: link', ...);
test('link whose text is another URL renders as plain text', ...);
test('display names are NFC, case-insensitively unique, reserved names refused', ...);
test('rate limiter refills and reports retryAfter', ...);
```

</details>

### Task 32. Wallet sign-in, sessions and CSRF

**Planned files** · `apps/community/src/auth/{challenge.ts,verify-signin.ts,chain-view.ts,session.ts,csrf.ts,admin-session.ts}`, `apps/community/src/server/routes/signin.ts`, `apps/community/src/render/pages/signin.ts`, `apps/community/src/client/{signin-flow.ts,signin-island.ts}`, `apps/community/vite.config.ts`, `package.json`, `community:build`, `community:admin-session`, `apps/community/test/{signin,session,csrf,signin-flow}.test.ts`

Generate a 32-byte random nonce with five-minute expiry. Follow community §8.2 G1–G11, returning the first SIGNIN_ failure (SIZE, DECODE, CHAIN, ORIGIN, NONCE, EXPIRED, UNVERIFIED, STALE, NOACCT, POLICY, SUITE, SIG_A, SIG_B or BANNED). G6 maps NO_PROOF to NOACCT and other unverified results to UNVERIFIED. Exceeding signInMaxHeaderAgeMs returns STALE. G11 atomically consumes only unused nonces with used_ms IS NULL. ChainView wraps a long-lived LightClient with agreeTrustRoot, configured RPCs, trust sources and max age, then verifiedAccount. Test via fake ChainView or RPC backed by real signed history.

POST /api/signin/challenge accepts address and returns message hex and expiresAtMs. POST /api/signin/verify accepts message and witness and returns a session cookie with successful address or HTTP 400 with code. For file or hex forms use Request.formData(), 303 on success or rerender with code. Generate a 32-byte base64url session token, storing SHA-256 hex. Set qc_session HttpOnly, SameSite=Lax, Path=/, Secure over HTTPS and seven-day expiry. Delete sessions on logout or account removal. Hourly clear expired sessions and challenges more than a day old. Enforce timing-safe _csrf or X-CSRF-Token equality and Origin matching publicOrigin, returning 403 otherwise. Apply Origin checks and rate limits to sign-in APIs.

The wallet tab opens walletUrl plus #/sign, checks configured origin and opened window, targets qc:connect and qc:sign only there, times out after five minutes and cancels on close. Track idle → popup → connected → challenged → signing → verifying → done, failure, blocked popup or cancellation. Provide a script-free CLI tab with address form, M hex, `qc message sign <M-hex> --out signin.qcw` and file upload or pasted hex. The historical admin-session command was limited to configured admins, issuing a single-use ten-minute login link with admin_session moderation audit. Bundle client modules via community:build.

<details>
<summary>Original test cases</summary>

```ts
test('wallet library signs, verify opens a session', ...);
test('each G step fails with its own code', ...);
test('two concurrent verifies with one nonce open exactly one session', ...);
test('RPC down gives SIGNIN_UNVERIFIED and never a weaker path', ...);
test('session cookie flags; Secure only for an https origin', ...);
test('POST without CSRF token or with a foreign Origin is 403', ...);
test('command-line path works without JavaScript with a pasted witness', ...);
test('signin flow reports popup-blocked when window.open returns null', ...);
test('signin flow ignores messages from other origins or windows', ...);
test('admin-session refuses non-admin addresses and logs the action', ...);
```

</details>

### Task 33. Forum, account and moderation UI

**Planned files** · `apps/community/src/server/routes/{forum.ts,account.ts,mod.ts,api.ts}`, `apps/community/src/render/pages/{forum-list.ts,topic.ts,compose.ts,profile.ts,settings.ts,mod-queue.ts,mod-log.ts}`, `apps/community/src/client/preview-island.ts`, `apps/community/test/{forum-routes,account-routes,mod-routes,escaping}.test.ts`

Implement community §7 routes for forum, category, topic, compose, address profile, settings, export/delete and moderation and public log. POST /api/preview returns Markdown previews with a 30/minute limit. Bind every write form to a ten-minute form_id. Redirect duplicates to the original result. On session expiry retain draft text and offer sign-in. Pair every name with the first 10 and last 6 address characters and a role-derived badge. Use verifiedAccount for profile chain data and label unverified states (I10). Restrict the queue to staff. Label deleted accounts. Sort by latest activity, display language badges and support ?lang= with all languages as default. Apply §9 limits including lower rates for accounts under 24 hours and localized 429 responses. Review desktop and phone screenshots with formsemble.

<details>
<summary>Original test cases</summary>

```ts
test('every user field is escaped on every page', ...);
test('compose keeps the draft when the session expired', ...);
test('double submit creates one topic', ...);
test('announcements accept topics only from staff', ...);
test('mod log is public and shows deleted accounts as deleted', ...);
test('export downloads JSON; delete needs explicit confirmation', ...);
test('profile shows the balance with its finality label; unverified stays unverified', ...);
test('posting over the rate limit gives 429 with a localized message', ...);
test('integration: challenge, wallet-library signature, verify, topic, reply, vote, report, hide, mod log, export, delete', ...);
```

</details>

### Task 34. Content, live network, search indexing and English specification

**Planned files** · `apps/community/content/{en,tr}/{home,learn,join,validators,network,docs,roadmap,faq,code-of-conduct,privacy,contribute}.md`, `apps/community/src/render/{content.ts,diagrams.ts}`, `apps/community/src/server/{network.ts,routes/content.ts,routes/seo.ts}`, `apps/community/src/client/network-island.ts`, `docs/spec/qubitcent-spec-v0.1.en.md`, `apps/community/test/{content,network,seo}.test.ts`

Render repository Markdown with escaped raw HTML, level two and three headings and named inline SVG diagram markers. Poll /status and /validators with ordered fallback every 10 s and a 3 s timeout. Track height, validator count, final/unverified, lastOkMs and reachability. After 60 s of failure mark unreachable and retain timestamped prior values. Expose /api/network with 10 s client refresh.

Follow community §7 for home and §13 for privacy. The original /docs plan served the authoritative Turkish specification, a labeled nonbinding English translation, designs, README and measurements server-side. Never invent roadmap dates. Include every available language and hreflang in /sitemap.xml. Exclude /api/, /mod and /settings from /robots.txt.

<details>
<summary>Original test cases</summary>

```ts
test('every content page exists in every available locale with the English section count', ...);
test('network poller fails over, turns unreachable after 60 s and keeps the last values with their time', ...);
test('unverified finality is shown as unverified (I10)', ...);
test('sitemap lists every page in every locale with hreflang and x-default', ...);
test('content renderer escapes raw HTML in repository content', ...);
```

</details>

### Task 35. Eight additional languages and RTL review

**Planned files** · `apps/community/src/i18n/catalog/{zh-Hans,hi,es,ar,fr,bn,pt-BR,ru}.ts`, `apps/community/content/{zh-Hans,hi,es,ar,fr,bn,pt-BR,ru}/*.md`, `apps/community/i18n/glossary/{zh-Hans,hi,es,ar,fr,bn,pt-BR,ru,tr}.json`, `apps/web/src/i18n/catalog/{zh-Hans,hi,es,ar,fr,bn,pt-BR,ru}.ts`, `apps/community/test/rtl.test.ts`

Offer the same original ten locales on both applications. Maintain matching glossary keys and consistent translations. Preserve Latin digits for technical values and localize dates and counters. Review English, Turkish and Arabic desktop and phone screenshots with formsemble and check Simplified Chinese and Russian for overflow.

<details>
<summary>Original test cases</summary>

```ts
test('all 10 catalogs (community and web) have every key and placeholder', ...);
test('plural messages cover CLDR categories in all 10 locales', ...);
test('ar pages carry lang=ar dir=rtl; the other nine are ltr', ...);
test('heights, amounts and addresses use Latin digits in ar, hi and bn', ...);
test('glossaries have the same keys in every language', ...);
```

</details>

### Task 36. End-to-end verification and documentation

**Planned files** · `README.md`, `README.tr.md`, `docs/architecture.md`, `docs/getting-started.md`, `docs/operations.md`, `.tr.md`, `docs/community-deploy.md`, `docs/screenshots/community/*`, `packages/cli/test/readme.test.ts`, `docs/deviations.md`, `docs/glossary.md`

These were original acceptance goals. Completion requires separate evidence.

1. Run typecheck and the full suite. Record duration and counts. Require five consecutive passing suites on one machine and a clean status after two vectors checks (F17).
2. Initialize and start devnet. Require four producing nodes agreeing on height and AppHash and a healthy community server on 127.0.0.1:8090 with every /healthz component reporting ok.
3. Create a browser wallet, download both backups, obtain test funds from the faucet, send, locate the transfer in the explorer, rotate and measure dual signing. Capture each screen.
4. Sign in with the web wallet, start a topic, reply and vote. Switch en → tr → ar, check phone layout and test CLI sign-in. Archive community screenshots.
5. Stop one node and observe three-node progress. Stop another and confirm a halt, network unavailable status, SIGNIN_STALE or SIGNIN_UNVERIFIED for new sign-ins and continued existing sessions. A shorter header-age limit is allowed for testing. Restart and verify recovery.
6. Generate a bench record and README results with T0 caveats. Document purpose, testnet-only scope, plaintext key warnings, PowerShell and bash quickstarts, commands, ports, web:build before devnet:start and Node/OpenSSL, port and stale lock troubleshooting. Cover architecture, transaction and block lifecycle, browser/RPC/node/peer trust boundaries, first 30 minutes, signer transfer and lock recovery, state sync, pruning, halt reporting and backups. Test every README npm script against root package.json and record a clean-clone walkthrough. The deployment guide covers reverse proxy, TLS, trustProxy, supervision, backup, operator information and chain reset (F15).
7. The historical plan ended with a graphify update. Current project rules require an explicit request before refreshing a graph.
