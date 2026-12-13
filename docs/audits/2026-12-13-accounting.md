# Payment accounting review

13 December 2026 · Qubitcent v0.1 · Synthetic balances only

Baseline `35060708d256a42468ddb5578fc3623774c6d350`. This engineering review follows a payment from the amount entered in the wallet through block execution, durable acceptance and proof of its charge. It covers local fixtures and a four-validator devnet. It does not certify a production monetary policy or the independence of operators.

## What changed

| Boundary | Finding | Regression check |
| --- | --- | --- |
| Ledger | A non-batch transaction could advance an exhausted sequence. Fee-pool and future activation checks also differed by operation. | Reject a terminal sequence, an overflowing fee pool and an unrepresentable H+2 key activation before applying changes. Check all output body errors before recipient overflow. |
| Block accounting | A balanced total could hide compensating errors in reserve, fees or burns. A sequence could disagree with the pre-block or final account. | Reconcile the sequence chain and each global counter against the execution trace. Inject a compensating posting error and require an invariant violation. |
| Node application | A direct caller could commit a valid prefix of a block containing a rejected transaction, or overlap two finalizations. Normal proposal processing already rejected invalid blocks. | Reserve the height before asynchronous verification. Reject a second finalization. Halt before publishing state from a block with a failed result, even in diagnostic mode. |
| Wallet | The single-payment path needed stronger binding between reviewed bytes, the account lock and the signed envelope. The web wallet assumed a fixed expiration window. | Recompute the transaction ID, check the sender, sequence, amount and cap, pin the decoded envelope and apply the chain expiry limit before signing and submission. |
| Receipt | The client checked the result commitment without reconciling the fee against the signed maximum and the genesis price. | After verifying the transaction and its signed successor, require a successful result, fee no higher than the cap and fee equal to committed weight times base price. |

## Independent checks on the amounts

For a signed first spend to 32 distinct recipients using the default research parameters, the fee is 2,097,800 base units plus 500,000 per newly created account. The [matrix test](../../packages/core/test/transfer-batch.test.ts) exercises each possible creation count from 0 through 32 with an exact sender balance and again with one unit missing. It checks each credit, the entire debit, sequence, reserve, fee pool and supply. The shortfall cases must leave all accounts and fees unchanged. Large values above JavaScript's safe integer range stay in integer arithmetic.

The [node test](../../packages/node/test/app.test.ts) also checks a recipient created between admission and proposal. The payment must pay the lower actual fee and replay to the same state. The [wallet integration](../../packages/wallet/test/devnet-receipt.ts) reconciles sender and recipient balances against the signed result of both a single payment and a batch. A receipt proves the committed result through the configured trust root. Calculating the weight independently for the historical account set requires replay.

No new issuance or distribution is enabled. The reserve is fixed. Bonding moves value out of spendable balances, and unbonding returns it after maturity. Slashed units burn. Fees stay in the pool. The [decision register](../deviations.md) tracks pending economic choices. Both signatures and the existing strict greater-than-two-thirds voting rule remain required.

## Reproduction

Use Node.js 24 with OpenSSL 3.5 at the repository root.

```sh
npm ci
npm run check:public-files
npm run typecheck
npm run vectors
npm run web:build
npm test
node scripts/signature-cost.ts
```

The [published measurement](../../apps/web/public/batch-cost.json) is one run with synthetic payments. Compare encoded byte lengths, fee amounts and signature counts. Compressed signature lengths can vary between runs. The website illustrates one sender paying 2–32 recipients. The wallet SDK needs a batch-enabled research chain. The browser wallet still sends individual payments.

## Release boundaries

Review terminal-value validation across all operators before changing a running network. Ordinary wire formats, vote thresholds, locking and signer journals are unchanged. This review used no real funds. Public testing still requires published test genesis, independent endpoints and reset rules. Real value remains gated by approved allocations, independent control of voting power, external review, recovery exercises and the remaining [mainnet requirements](../genesis-mainnet.md).
