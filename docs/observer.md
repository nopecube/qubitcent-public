# Operate a read-only testnet observer

An observer lets people check a chain, verify an account proof or inspect a committed receipt without a signing key. It has no vote. Adding observers does not change the validator set, the locking rules or the voting power needed to commit a block. Use synthetic balances only. See [network security](network-security.md) for the separate conditions for a network carrying real value.

This guide describes the [RPC implementation](../packages/node/src/rpc/server.ts). All example domains are placeholders. No public endpoint, operator approval or running testnet is implied.

## Keep public reads separate from private services

| Boundary | Operator responsibility |
| --- | --- |
| Public HTTPS gateway | Terminate TLS. Expose only the reads listed below. Apply per-client rate limits, bandwidth limits and an overall request deadline. |
| Observer process on the same host | Bind RPC to loopback. Run under a dedicated account with its own data directory. Keep validator keys, wallet backups and faucet credentials out of this directory. |
| P2P transport | Connect to authorized peers. External connections require authenticated peer TLS and the network’s dedicated peer CA. The public HTTP gateway does not forward P2P traffic. |
| Private services | Keep full RPC, transaction submission, faucet, administration, diagnostics and recovery behind separate access controls. Never route an observer failure to a full node as a fallback. |

`rpcMode` defaults to `full` for existing local deployments. Setting only `validator: false` still leaves transaction submission available. Use `"rpcMode": "observer"` explicitly. Startup rejects a signing validator, any `faucetKeyDir`, an unknown mode, or an RPC host other than `127.0.0.1` or `::1`. Omitting `rpcHost` selects `127.0.0.1`.

The restriction applies to HTTP. An observer still receives and processes network data through P2P. It stores chain data locally and needs disk space, CPU and memory for verification. This mode does not grant P2P admission or remove a snapshot recovery guard.

## Rehearse locally

Use a fresh observer home outside the checkout. With the default four-node [local devnet](../README.md) running, copy only `devnet/node-0/genesis.json` into the new home as `genesis.json`. Do not copy the validator’s configuration, state, keys or signing history. Place the following in the observer home as `config.json`.

```json
{
  "moniker": "observer-lab",
  "validator": false,
  "rpcMode": "observer",
  "rpcHost": "127.0.0.1",
  "rpcPort": 27657,
  "listenHost": "127.0.0.1",
  "p2pPort": 27656,
  "peers": ["127.0.0.1:26656", "127.0.0.1:26666"],
  "trust": {
    "sources": ["http://127.0.0.1:26657", "http://127.0.0.1:26667"]
  },
  "corsOrigins": []
}
```

Run from the repository root after installing dependencies. Replace the path with the new home.

```sh
node packages/node/src/main.ts --home /path/to/observer-lab
```

The startup line must show loopback RPC on port 27657. These two local trust sources share a machine and an administrator. They exercise the software without establishing independent control.

## Prepare an independently operated testnet observer

Use a separate, clean home. Obtain the approved testnet genesis, chain ID and a recent checkpoint through independent operator channels. Compare the complete genesis and the checkpoint height and hash before exposing any reads. An observer refuses to serve a genesis above 16 MiB or one with extra top-level, account or validator fields. Resolve discrepancies with the network operators. Editing the document can change the chain ID.

This example keeps the incoming P2P listener local and dials external peers. Replace the example URLs, peer addresses, name and certificate paths with approved values. Relative certificate paths resolve from the observer home.

Enable `archive` before the first start. The [30-day study](testnet-window.md) needs the full history from height 1 for each daily export. The default pruning window is 21 days. If an observer has already pruned history, restore and verify a complete archive before relying on it. Changing the setting cannot recover deleted blocks.

```json
{
  "moniker": "observer-east",
  "validator": false,
  "archive": true,
  "rpcMode": "observer",
  "rpcHost": "127.0.0.1",
  "rpcPort": 27657,
  "listenHost": "127.0.0.1",
  "p2pPort": 27656,
  "peers": ["peer-a.example:26656", "peer-b.example:26656"],
  "p2pTls": {
    "certPath": "peer/leaf.pem",
    "keyPath": "peer/leaf.key",
    "caPath": "peer/ca.pem"
  },
  "trust": {
    "sources": ["https://witness-a.example", "https://witness-b.example"]
  },
  "corsOrigins": ["https://wallet.example"]
}
```

The [peer transport](../packages/node/src/p2p/tcp.ts) checks that the leaf certificate’s common name equals the node moniker. Peer certificates must validate for the dialed hostname or IP. Protect the observer’s transport key separately. It is distinct from a consensus signing key.

Choose sources operated by different organizations with separate administrators and infrastructure. Two URLs, ports or certificates do not establish independence. A gateway should never use itself as an independent witness. Use HTTPS sources without credentials, query strings or fragments. Configure exact browser origins. The node also permits local development origins. Browser CORS settings do not restrict direct HTTP clients.

## Gateway contract

Forward only these exact GET targets. `H` is a positive decimal height without leading zeros. Use canonical lowercase addresses for the configured chain. Allow `?prove=1` only on the account and research receipt paths listed below. Keep the query in the cache key. Reject path aliases, redirects to private services and request bodies. Forward OPTIONS only for allowed reads if browser preflight is required.

| Target | Result |
| --- | --- |
| `/status` | `rpcMode`, `chainIdHex`, `chainName`, `height`, `step`, `appHashHex`, `latestBlockTimeMs`, `catchingUp`, `votingPower`, `finality.state` and `invariants` |
| `/genesis` | The validated genesis file as read |
| `/trust-root/H` | Header hash and time at that height |
| `/light/H` or `/light/latest` | Encoded header and commit, current and next validator sets |
| `/account/ADDRESS?prove=1` | Committed account and proof response. No pending `nextSequence`. |
| `/tx/ID` | Committed location and execution result for a 96-character lowercase hex ID |
| `/tx/ID?prove=1` | Devnet and testnet only. Committed location, result, signed transaction and both [receipt paths](signature-efficiency.md#compact-receipts) |
| `/block/H` | Height, encoded `blockHex` and execution `results` for receipt verification |

The observer hides pending transactions, signing state, peer count, trust-source lists and detailed finality reasons. It excludes SSE, metrics, mempool, block listings, standalone commits, snapshots and other unlisted routes. A pending transaction and an unknown transaction both return 404. A future or pruned light block also returns 404. A wallet can verify a receipt only when it has the necessary history and the signed successor at H+1. Set `archive: true` on a public observer: a non-archive node deletes heights older than the unbonding window (21 days by default).

POST returns 405 before transaction admission, including requests using `Expect: 100-continue`. A GET with a body returns 400. HEAD is disabled. No read here submits a transaction or certifies that a payment is safe.

## Verify locally before enabling the gateway

Run these checks against your own observer. They use no account data and submit no transaction bytes.

```sh
base=http://127.0.0.1:27657
curl -fsS "$base/status"
curl -fsS "$base/light/latest" -o /dev/null
curl -sS -o /dev/null -w '%{http_code}\n' "$base/metrics"
curl -sS -o /dev/null -w '%{http_code}\n' "$base/mempool"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$base/tx"
curl -si -X OPTIONS -H 'Origin: https://wallet.example' "$base/status"
```

1. Verify `rpcMode` is `observer` and the chain ID matches the approved genesis. Wait for a committed block and for sync to complete before checking `/light/latest`. Treat `HALTED`, `catchingUp: true`, stale blocks, violated invariants and unverified finality as reasons to withhold the endpoint.
2. Expect 404, 404 and 405 for the two private reads and POST. Expect 204 with `Access-Control-Allow-Methods: GET` for OPTIONS. The example wallet origin receives `Access-Control-Allow-Origin` only in the second configuration.
3. At the same retained height on each observer, compare `/trust-root/H` against the independent checkpoint. Verify signed light blocks and account or receipt proofs with the light client. A status response by itself is a report from one server.
4. Repeat the checks through an authorized staging gateway. Verify private routes stay closed when the upstream is unavailable. Review access logs, traces and error reports for addresses and transaction IDs. Disable raw target logging and shared response caches. Preserve `Cache-Control: no-store` and `Vary: Origin`.

The focused repository test runs without a public gateway.

```sh
node --test --test-name-pattern='^(config|rpc): observer' packages/node/test/node.test.ts
```

## Capacity and stop conditions

The server allows up to 128 connections and four active observer reads, holding each slot until the read completes and the response drains or closes. The fifth concurrent read receives 429 with `Retry-After: 1`. Use bounded retries with jitter. The HTTP server sets a five-second header timeout, ten-second request timeout and 15-second socket inactivity timeout. These are separate from the gateway’s overall deadline.

An individual serialized response above 16 MiB returns 503 with `RESPONSE_TOO_LARGE`. Four replies at the limit would contain 64 MiB of payload. Encoding, parsing, queued buffers, node state and history increase memory use beyond that figure. The cap applies after serialization. It is neither a memory limit nor a throughput guarantee. Measure the largest blocks, proof latency, disk growth, restart time, bandwidth and error rates on the actual operator host.

When checkpoints disagree, the chain stalls or error rates exceed the operator’s tested limits, withdraw the gateway from service. Keep the observer isolated for investigation. Compare the last trusted height and block hash with independent operators and preserve the node’s recovery records. Restore public reads only after the discrepancy is resolved and all checks pass. Keep the private RPC boundary intact throughout.
