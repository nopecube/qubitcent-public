# Qubitcent community platform design

7 December 2026 · [Reference implementation design](2026-12-07-qubitcent-v01-reference-design.md) · [Protocol specification v0.1](../../../PROTOCOL.md)

> **Historical snapshot.** This English translation preserves the original record, including its proposed ten-language interface, community features and deployment assumptions. These requirements reflect the plan on 7 December 2026. See the [current project status](../../../README.md) for what ships today.

The labels distinguish **[U]** user decisions, **[S]** specification requirements, **[K]** decisions made in this design and **[T]** testnet-only parameters.

## 1. Purpose and rationale

The platform is the public face of Qubitcent. It serves three purposes.

1. Explain the project in plain language in each visitor’s language. Why use post-quantum cryptography? Why require two independent signatures? Why do testnet coins have no real value?
2. Help people participate. Show live network status and explain how to create a wallet, get test coins from the faucet, send a transaction and run a validator.
3. Give the community a place for announcements, discussions, improvement proposals and support.

Members sign in with a Qubitcent wallet using the protocol context reserved for off-chain messages and sign-in (`qubitcent/msg/1`, [S]). The platform also demonstrates dual-signature authentication in use.

## 2. User decisions [U]

- **Site type.** Members sign in with a wallet to write announcements, start discussions, submit proposals and comment. This interactive platform needs a server, a database and moderation.
- **Languages.** English is the default. The initial selection covered nine widely spoken languages including Turkish. Adding Russian at approval brought the total to ten.
- **Approval on 7 December 2026.** Sections 19 and 20 were approved as proposed. The network app, including the wallet, explorer, validators and benchmarks, also supports all ten languages. Sign-in requires an on-chain account. Community channels are omitted for now.

## 3. Goals, exclusions and failure conditions

### Goals

- Provide a complete interface and core pages in ten languages, including correct right-to-left Arabic.
- Support both web wallet sign-in through a popup and command-line sign-in with `qc`. The latter must work with JavaScript disabled.
- Provide forum categories, topics, replies, votes, reports, moderation, a public moderation log and search.
- Render pages on the server so they load quickly, are indexable and remain readable without JavaScript.
- Show a live network summary and link to the wallet and explorer.
- Map each rule to at least one test and verify the appearance with browser screenshots.

### Outside v0.1

- Email and password sign-in or social sign-in.
- Private messages, file and image uploads, and real-time chat.
- On-chain governance. Proposals are nonbinding.
- Email or push notifications.
- Machine translation of posts.
- Rewards, token distribution and federation.

### Conditions that constitute failure even if the software works

- Sign-in accepts a single signature or falls back to weaker verification. This follows invariant I6 in the reference design.
- A user’s private key reaches the server or community page.
- Test coins are presented as valuable.
- The platform collects unnecessary personal data through IP logs, email, trackers or third-party resources.
- User content can execute scripts (XSS), or another site can perform actions on a user’s behalf (CSRF).
- An unverified account or unverified finality appears verified (I10) [S].

## 4. Constraints

The design records the following observations and choices for the development machine on 7 December 2026.

- Node v24.18.0 includes `node:sqlite` with SQLite 3.53.1. FTS5 and its trigram tokenizer worked in substring searches in Chinese, Hindi, Arabic, Turkish and English.
- The Node build includes full ICU. `Intl.PluralRules` and date formatting worked for all ten languages. Arabic uses six plural categories and Russian four (`one`, `few`, `many`, `other`). Trigram search was also tested in Cyrillic.
- Node’s type stripping cannot execute JSX. Server templates therefore use tagged template literals in `.ts` files. Vite bundles the interactive browser components.
- The server adds no runtime dependency. It uses `node:http`, `node:sqlite`, `node:crypto` and `@qubitcent/core`.
- Signature verification follows the reference design, with OpenSSL on the node (`@qubitcent/core/openssl`) and noble in the browser wallet.

## 5. Approaches

| Approach | Benefits | Costs | Decision |
| --- | --- | --- | --- |
| A. In-repository Node service with server-rendered HTML, `node:sqlite` and core signature verification | No additional installation. Reuses QCE-1, bech32m, the light client and OpenSSL verification. Demonstrates `msg/1` sign-in as part of the protocol. Runs on the Windows development machine. | Forum features must be built from scratch. Moderation tools remain basic. | **Selected [K]** |
| B. Discourse with a post-quantum sign-in bridge (DiscourseConnect) | Mature forum and moderation tools. | Requires Ruby, PostgreSQL, Redis, Docker and a custom bridge service. Discourse limits the ten-language interface and visual design. | Rejected |
| C. Static site with GitHub Discussions or Discord | Lowest cost. | Lacks wallet sign-in and the requested interactive platform. | Rejected |

## 6. Components

```
apps/community        Node 24 community server with no build step, browser components built with Vite
  src/server/         HTTP, routing, security headers, sessions, CSRF, rate limits
  src/auth/           Sign-in challenge, G1–G11 verification sequence, light client integration
  src/forum/          Categories, topics, posts, votes, reports, moderation
  src/db/             node:sqlite schema, migrations, repositories
  src/render/         Safe HTML templates, page layout, Markdown subset
  src/i18n/           Language selection, ten message catalogs, formatting
  src/client/         Wallet sign-in, live network data, preview
  content/<locale>/   Markdown pages for each language
packages/core         msg.ts for encoding, decoding and verifying QCM-1 off-chain messages
packages/wallet       signMessage and verifiedAccount (light client verification, also in browsers)
packages/cli          qc message sign | verify
packages/ui           Shared CSS design tokens for apps/web and apps/community
apps/web              #/sign signature request page in a popup
```

## 7. Information architecture and pages

Each page sits under `/{locale}/…`. The locale codes are `en`, `zh-Hans`, `hi`, `es`, `ar`, `fr`, `bn`, `pt-BR`, `ru` and `tr`.

| Page | Path | Content |
| --- | --- | --- |
| Home | `/` | One-sentence introduction, testnet warning, live network summary, three steps to join, latest announcements and discussions |
| How it works | `/learn` | Reasons for post-quantum cryptography and two independent signatures (ML-DSA-65 ∧ SLH-DSA-SHA2-192s), policy and rotation, BFT finality, light client, trust root, conditional security claim and limits [S] |
| Join the testnet | `/join` | Create a wallet, download both backups, use the faucet, send a transaction and find it in the explorer. Include the CLI equivalent for each step. |
| Become a validator | `/validators` | Minimum self-bond, consensus key, proof of possession (PoP), uptime, jailing, penalties and node operation |
| Network status | `/network` | Live summary, validator count and link to the explorer |
| Documentation | `/docs` | Turkish specification (authoritative) and its English translation (informative), design, README, test vectors and benchmark records |
| Roadmap | `/roadmap` | Next steps from the specification (WP06, WP07, WP04, v0.2 update) and open questions. Avoid invented dates. |
| FAQ | `/faq` | Frequently asked questions |
| Code of conduct | `/code-of-conduct` | Community rules and moderation principles |
| Privacy | `/privacy` | The same data inventory as in §13 |
| Contribute | `/contribute` | Code, translation corrections, testing and security reports |
| Forum | `/forum`, `/forum/c/{slug}`, `/forum/t/{id}`, `/forum/new` | §10 |
| Profile | `/u/{address}` | Display name, shortened address, role badge, on-chain balance, validator status and posts |
| Account | `/signin`, `/settings`, `/settings/export`, `/settings/delete` | §8 and §13 |
| Moderation | `/mod` (staff), `/mod/log` (public) | §10 |

The header on every page contains Learn, Testnet, Forum, Docs, a language selector and a sign-in button. The footer links to the roadmap, FAQ, rules, privacy, contribution guide, wallet, explorer and any configured community channels. It carries the notice “Research testnet. Coins have no value.”

The server also provides `/healthz`, `/robots.txt` and `/sitemap.xml`. The sitemap lists all languages with `hreflang`.

## 8. Identity and Qubitcent sign-in

### 8.1 QCM-1 message [K] and context [S]

QCE-1 encoding rules apply [S]. Integers are big-endian. Fixed-length fields have no prefix. Variable-length fields have a u32 length prefix and an upper bound. Trailing bytes invalidate the message.

| # | Field | Type and meaning | Bytes |
| --- | --- | --- | --- |
| 1 | magic | ASCII `QCM1` | 4 |
| 2 | format_version | u8 = 1 | 1 |
| 3 | purpose | u8. Only 1 (SIGN_IN) is valid in v0.1. | 1 |
| 4 | chain_id | Network ID | 48 |
| 5 | account_id | Account signing in | 48 |
| 6 | origin | u32 length ‖ ASCII, 8–255 bytes. Use `https://host[:port]` or locally `http://127.0.0.1:port` or `http://localhost:port`. Lowercase only, without a path, query or fragment. | 4 + n |
| 7 | nonce | 32 random bytes generated by the server | 32 |
| 8 | issued_at_ms | u64 | 8 |
| 9 | expires_at_ms | u64. issued_at_ms < expires_at_ms ≤ issued_at_ms + 600,000 | 8 |

The message occupies 154 + n bytes, or 189 bytes for a 35-character origin.

**Signatures**

- `sigA = ML-DSA-65.Sign(skA, M, ctx="qubitcent/msg/1")`
- `sigB = SLH-DSA-SHA2-192s.Sign(skB, M, ctx="qubitcent/msg/1")`

**Witness.** Use the transaction witness format `suite_id ‖ sigA ‖ sigB ‖ reveal_flag ‖ [enc(P0)]`. QC-SUITE-1 requires 19,536 bytes, or 21,538 bytes with the P0 reveal.

Both the magic bytes (`QCM1` ≠ `QCT1`) and context (`msg/1` ≠ `tx/1`) differ from those used for transactions. A sign-in signature therefore cannot serve as a transaction signature.

### 8.2 Verification sequence [K]

The server runs the steps in order and returns the first failure code. Errors never trigger a weaker verification path.

| Step | Check | Code |
| --- | --- | --- |
| G1 | M ≤ 512 bytes and the witness matches the exact size for its suite | SIGNIN_SIZE |
| G2 | QCE-1 parses M completely | SIGNIN_DECODE |
| G3 | Correct magic, format_version and purpose. The chain_id matches the configured network. | SIGNIN_CHAIN |
| G4 | The origin equals the server’s configured public origin | SIGNIN_ORIGIN |
| G5 | The nonce is registered and unused. The account_id and times match the record. | SIGNIN_NONCE |
| G5′ | now ≤ expires_at_ms | SIGNIN_EXPIRED |
| G6 | A trust root exists and the light client is safe. The verified header for the account proof is at most 10 minutes old [T] (configurable). The on-chain account has a valid inclusion proof against the header’s AppHash. | SIGNIN_UNVERIFIED / SIGNIN_STALE / SIGNIN_NOACCT |
| G7 | Resolve the policy as in transaction step 7 [S]. If state has no policy, require reveal_flag = 1 and matching account_id(P0). Otherwise require reveal_flag = 0 and use the stored policy. | SIGNIN_POLICY |
| G8 | The witness suite_id matches the policy, and the suite’s status permits spending under transaction step 10 [S] | SIGNIN_SUITE |
| G9 | The ML-DSA signature is valid | SIGNIN_SIG_A |
| G10 | The SLH-DSA signature is valid | SIGNIN_SIG_B |
| G11 | Consume the nonce in a single database transaction. Only one of two concurrent requests may succeed. Check that the account is allowed to sign in and open the session. | SIGNIN_NONCE / SIGNIN_BANNED |

**Why require an on-chain account? [K]** The state tree provides no proof of absence. A missing account and an RPC falsely claiming it is missing are indistinguishable. Someone could claim a rotated account is absent and try signing in with its original P0 keys. Requiring proof of inclusion closes that path. In practice, an account must have received test coins at least once, which also introduces the user to the testnet. Checking bans after verifying signatures keeps ban status private from anyone unable to prove account ownership.

**Why limit header age? [K]** A dishonest RPC can present a signed but stale header from before a policy change. This would allow an attempt with old, possibly compromised P0 keys. The design assumes a healthy network produces a block at least every 60 seconds. Headers older than 10 minutes fail with SIGNIN_STALE. A stalled chain therefore prevents new sign-ins. Existing sessions continue working so staff can announce outages. If an administrator has no active session, `npm run community:admin-session -- <address>` on the server host creates one only for a configured administrator address. It records the action in the moderation log and leaves web sign-in unchanged. Access to that host already confers full privileges.

**Verified account.** The `verifiedAccount(client, address, trust)` function in `packages/wallet` returns account state with a Merkle proof against a header verified by the light client. It runs in browsers too. Web wallet balance verification (Task 26) and the community server use the same code.

### 8.3 Challenges and sessions

- **`POST /api/signin/challenge {address}`**
  - Validate the bech32m address using the configured HRP.
  - Generate a 32-byte nonce. Set issuance to now and expiration to five minutes from now [T].
  - Store the nonce, account_id and timestamps. Return M in hexadecimal.
  - Delete expired challenges after one day.
- **`POST /api/signin/verify {message, witness}`** accepts JSON or a form submission. The command-line flow accepts an uploaded file or pasted hex through the form. Apply G1–G11 and open a session on success.
- **Session management**
  - Generate a random 32-byte token. Store only its SHA-256 digest in the database.
  - Set `qc_session` with `HttpOnly`, `SameSite=Lax` and `Path=/`. Include `Secure` for HTTPS origins.
  - Sessions last seven days [K]. Delete them at sign-out or account deletion.
  - Each session has its own CSRF token.

### 8.4 Web wallet popup flow [K]

```
Community page                           Wallet (apps/web, #/sign)
window.open(walletUrl + '#/sign')  →
                                    ←    {type:'qc:ready', v:1}           Send to '*' with no secrets.
{type:'qc:connect'}                →                                       Send to the configured wallet origin.
                                         User selects an account and approves sharing the address with <origin>.
                                    ←    {type:'qc:connected', address}   Send to the connect event’s origin.
POST /api/signin/challenge
{type:'qc:sign', message}          →
                                         Decode M. If M.origin differs from the event origin, warn about phishing and refuse.
                                         Require the wallet’s chain_id and the selected account_id.
                                         Show the origin prominently, the account, expiration and “This will not move funds.”
                                         Sign A and B in a Web Worker and display elapsed time.
                                    ←    {type:'qc:signed', witness} or {type:'qc:rejected'}
POST /api/signin/verify → session
```

- The wallet accepts `qc:sign` only from the window and origin that sent `qc:connect`. It replies only to that origin.
- The community site sends `Cross-Origin-Opener-Policy: same-origin-allow-popups`. The wallet’s `#/sign` page must omit `Cross-Origin-Opener-Policy: same-origin`, which would sever the connection between windows.
- If the user closes the popup or no response arrives within five minutes, the page shows the canceled state.

### 8.5 Command-line flow

The Command line tab on the sign-in page works without JavaScript.

1. The user enters an address. The page shows the challenge and a ready-to-run command, `qc message sign <M-hex> --out signin.qcw`.
2. The CLI shows the origin, account and expiration, requests confirmation unless `--yes` is supplied, and writes the witness to a file.
3. The user uploads the file or pastes the hex. The server applies G1–G11.

## 9. Security and abuse prevention [K]

### Request protection

- Every authenticated POST must carry the form field `_csrf` or the fetch header `X-CSRF-Token`. Its `Origin` header must also match the public origin.
- Endpoints without sessions (`/api/signin/*`) check `Origin` and enforce rate limits.

### Response headers

- `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: same-origin`
- `Permissions-Policy` disables camera, microphone and geolocation.
- COOP follows §8.4.

### Rendering and input

Templates escape every value by default. Only `SafeHtml` produced by the safe renderer can insert raw HTML.

- The Markdown subset supports paragraphs, line breaks, bold, italics, inline code, code blocks, quotations, ordered and unordered lists, `http(s)` links and automatic links. It excludes headings and images.
- Escape every character first, then generate only the allowed tags.
- Links carry `rel="nofollow ugc noopener noreferrer"`.
- If the link text is a URL, it must match the destination. Render mismatches as plain text to prevent misleading links.
- Titles must contain 8–120 characters and bodies 1–20,000.
- Display names must contain 3–32 characters drawn from letters, digits, spaces and `._-`. Normalize to NFC and enforce case-insensitive uniqueness. Reserve names such as “admin”, “mod” and “qubitcent”.
- Limit biographies to 280 characters and report notes to 500.
- Place the shortened address (first 10 and last 6 characters) and role badge beside every display name. Derive the badge only from the role to prevent impersonation through names.

### Rate limits [T]

An in-memory token bucket enforces the following limits.

| Action | Limit |
| --- | --- |
| Sign-in challenge and verification | 10 per minute per IP |
| New topic | 3 per day for accounts on the platform less than 24 hours, otherwise 10 per day |
| Reply | 20 per day for new accounts, otherwise 200 per day |
| Vote | 100 per day |
| Report | 10 per day |
| Preview | 30 per minute |

Exceeding a limit returns 429 and a message in the user’s language. IP addresses stay in memory for rate limiting only. Exclude them from the database and logs. Error responses omit stack traces. Logs contain a request ID.

## 10. Forum model and moderation [K]

The v0.1 categories are fixed. Their display names come from the message catalogs.

| Category | Purpose |
| --- | --- |
| `announcements` | Only staff can start announcement topics |
| `general` | General discussion |
| `proposals` | Improvement proposals |
| `testnet` | Testnet help |
| `validators` | Validator operators |
| `research` | Research and development |

### Content rules

- **Topics** have a title, initial post, language tag (one of ten languages or “other”) and type (discussion, proposal or announcement). Staff can pin, lock or hide them.
- **Proposals** move from draft to discussion, then to accepted, rejected or withdrawn. Staff change the status and the system logs each change. Proposals are nonbinding.
- **Posts** can be edited by their authors for 60 minutes. Edited posts carry a marker. After that window, only staff can hide a post.
- **Voting** allows one reversible upvote per account per post.
- **Listings** sort categories by recent activity. All languages appear by default. Each topic has a language badge and users can filter by language.
- **Search** uses SQLite FTS5 with the trigram tokenizer for substring matching across scripts, including Chinese. Queries of three or more characters use the index. Many Chinese words have two characters, including the words for signature, node and wallet. Two-character queries therefore use a bounded, unindexed `LIKE` scan of the latest 5,000 posts, capped at 50 results and subject to a stricter rate limit. Reject one-character queries.
- **Reports** contain a reason (spam, harassment, off-topic, illegal or other) and a note. They go to the staff queue without automatically hiding content.

### Moderation

Administrators are identified by configured addresses. They appoint moderators. Moderators cannot assign roles. The remaining role is member.

Staff can perform these actions.

- Hide and restore posts.
- Lock, unlock, pin and move topics.
- Change proposal status.
- Suspend accounts for one hour to 30 days, ban accounts and lift suspensions.
- Close reports.
- **Administrators only** can permanently erase a post body for illegal content or a third party’s deletion request. This action is irreversible. Log the reason and omit the content.

Every action appears publicly at `/mod/log` with the moderator, action, target, reason and time. Suspended accounts retain read access only. Banned accounts cannot sign in.

## 11. Language support [U + D]

The planned languages are en (default), zh-Hans, hi, es, ar (right-to-left), fr, bn, pt-BR, ru and tr. The design used secondary accounts of Ethnologue’s 2025 total-speaker rankings to select the first eight languages, English, Mandarin Chinese, Hindi, Spanish, Arabic, French, Bengali and Portuguese. The user approved adding Russian, ranked ninth. Turkish is the tenth language. Changing a language requires one list entry and one catalog.

### URLs and language selection

- At `/`, consult the `qc_lang` cookie first, then `Accept-Language`, then default to en. Send a 302 redirect to the selected locale.
- The language selector sets the cookie.
- Every page lists `hreflang` alternatives and an `x-default` link to en.

### Direction, catalogs and formatting

- Set `lang` and `dir` on `<html>`. Use logical CSS properties such as `margin-inline-start` throughout. Mirror directional icons in right-to-left languages.
- `en.ts` is the source catalog. Other catalogs use its type so missing keys fail type checking. A test checks placeholders and plural categories (`Intl.PluralRules`) for every language.
- Format dates and relative times for each locale. Use Latin digits for technical values such as addresses, hashes, heights and amounts in every language to preserve copy and paste.

### Content and translation

- Store pages in `content/{locale}/{page}.md`. A test confirms every page exists in each language with the same number of sections as the English source.
- Detailed technical documents (specification, design and README) are in English and Turkish. Other locales link to them from the documentation hub and label the document language.
- Use AI-assisted translations with a glossary for each language. Disclose this in the footer and invite corrections through the Contribute page.
- Use system fonts and script-specific fallbacks. Avoid remote fonts.
- Keep user posts in the original language and filter them by language tag.

## 12. Live network summary

- **Collection.** Every 10 seconds, the server fetches `/status` and `/validators` from configured RPC endpoints, trying backups in order. It uses a three-second timeout and caches the result.
- **Display.** The home and network status pages render from the cache. `/api/network` serves the same data as JSON. The browser component refreshes every 10 seconds.
- **Outages.** After 60 seconds without a successful fetch, show a “Network unreachable” badge with the most recent values and their timestamp.
- **Finality.** Use the node’s `finality` field. If it says `unverified`, show that on the page as required by I10 [S].

## 13. Data, privacy and retention [K]

The platform stores the following information.

- Account address, display name, biography, language preference, role, join time, suspension and ban status.
- Session digests and challenges.
- Forum categories, topics, posts, votes and reports.
- Moderation log.

It stores no IP addresses, browser identifiers, email addresses or analytics. It loads no third-party resources.

**Retention.** Delete sessions after seven days and challenges after one day. Retain the moderation log permanently.

**Export.** `/settings/export` returns the user’s profile, topics, posts, votes and reports as JSON.

**Account deletion**

- Delete profile fields, sessions and votes.
- Keep posts under “deleted account”. At the user’s request, replace post bodies with “[deleted]”. For posts with an open report or hidden by moderation, preserve the body until the report closes.
- Keep a tombstone row containing only the address, join time, suspension and ban status, and deletion time. This prevents users from bypassing suspensions, bans or new-account limits. Signing in again with the same address reactivates that row with an empty profile. The address is already public on-chain.
- The moderation log shows “deleted account” for deleted accounts and retains the address of the staff member who acted.
- Describe these same rules on `/privacy`.

## 14. Operations and configuration [K]

### Configuration

Keep an example `community.config.json` in the repository and the actual file outside Git. Include the following fields.

- Public origin, listening address and data directory.
- Genesis path and HRP.
- RPC addresses.
- At least two trust-root sources and a maximum age of 14 days [S].
- Wallet and explorer URLs.
- Administrator addresses.
- Optional community channels. Hide empty entries.
- Security contact and default language.
- Operator name and contact information for `/privacy`.
- `trustProxy` defaults to `false`. When set to `true`, use only the last `X-Forwarded-For` value appended by a trusted reverse proxy as the client address. Keep rate counters in memory and never write the address to disk.

### Scope and deployment [K]

The deliverable is self-hostable software verified end to end on a local devnet. A public launch is a separate next step for the user. It requires a domain name, TLS, a server, a public testnet, a public faucet and independent trust-root sources. The design calls for configuration alone to support that step. The `/join`, `/validators` and `/network` pages show the configured endpoints and serve as local guides with devnet defaults. The server renders `/docs` and `/contribute` from the specification and design documents in the repository.

Task 36 includes a deployment guide at `docs/community-deploy.md` covering a reverse proxy, TLS, `trustProxy`, process supervision, backups and operator information.

### Chain resets [K]

Account IDs depend on chain_id, so a new genesis changes all addresses. The community database records a single chain_id on first startup. If the configured genesis yields another chain_id, the server refuses to start and explains why. The `npm run community:reset` command backs up and resets the database. For each new chain, `devnet:init` resets the community database and rewrites the administrator address. Account migration between chains is outside v0.1.

### Devnet

`devnet:init` also writes the community configuration, including the following values.

- Origin `http://127.0.0.1:8090`.
- RPC endpoints for all four nodes (26657 + 10i).
- Trust sources.
- Wallet URL `http://127.0.0.1:8080`.
- Devnet operator wallet as administrator.

`devnet:start` also starts the community server.

### Commands

- `npm run community:build` bundles the browser components.
- `npm run community:start` starts the server.
- `npm run community:backup` creates a consistent copy using `VACUUM INTO`.

### Monitoring

- `/healthz` reports the status of the database, RPC and trust root.
- JSON log lines contain time, level, request ID, path, status and duration. Exclude IP addresses.

## 15. Visual design

- Use the `formsemble` skill during implementation. Verify screenshots in en, tr and ar on desktop and phone.
- Share design tokens with the network app through `packages/ui`.
- Follow `prefers-color-scheme` for light and dark themes. Meet WCAG 2.2 AA contrast requirements and support complete keyboard operation.
- Base the visual language on two signatures (A + B). Draw diagrams as inline SVG.

## 16. Testing and verification

### QCM-1 encoding

- Test round-trip encoding and decoding.
- Reject trailing bytes, incorrect magic, an origin containing a path, a non-ASCII origin, an excessively long origin and an invalid time window.

### G1–G11

- Test success and failure for every step.
- Reject all of the following cases.
  - Only signature A is valid.
  - Only signature B is valid.
  - The signatures are swapped.
  - P0 is revealed for an account that already has a policy.
  - P0 does not match.
  - The suite is unknown.
  - RPC is unavailable.
  - There is no trust root.
- Verify that two concurrent requests using the same nonce establish exactly one session.

### Security

- Expect 403 for a missing or invalid CSRF token or the wrong Origin.
- Include at least 30 examples in the Markdown XSS test corpus, covering script tags, event attributes, `javascript:` and `data:` links, nested square brackets, HTML entities, Unicode direction controls and deceptive link text.
- Render a `<script>` test string in every user field on every page and verify escaping.

### Language support

Check key completeness and placeholder parity, plural categories, equal section counts across translated pages, `dir="rtl"` for `ar` and language selection.

### Database and permissions

- Migrations can run repeatedly.
- Members cannot moderate. Moderators cannot assign roles.
- Suspended accounts cannot post. Banned accounts cannot sign in.
- Cover proposal status transitions, account deletion and export.

### Integration test

Use an ephemeral port, temporary SQLite database, real QC-SUITE-1 keys from the fixture cache, a mock RPC and a signed test chain.

Exercise challenge → wallet library signature → verification → topic → reply → vote → report → hide → log → export → delete.

### End-to-end verification in the final task

With the devnet running, sign in through the web wallet in a browser, write a post, switch languages (en → tr → ar) and inspect the phone layout. Save screenshots under `docs/screenshots/community/`.

## 17. Task outline for the implementation plan

Move the existing Task 28 (end-to-end verification) to the end as Task 36. Insert these tasks after Task 27.

| Task | Scope | Dependencies |
| --- | --- | --- |
| 28 | QCM-1 (core `msg.ts`), `signMessage` (wallet), `qc message sign` and `verify` (CLI) | 7, 8, 11, 22 |
| 29 | Wallet `#/sign` page with a tested handshake state machine without JSX, origin validation, approval screen and worker signing | 26, 28 |
| 30 | Community server foundation, configuration, HTTP, routing, security headers, `SafeHtml` templates, layout, language infrastructure (en + tr), `/healthz`, scripts and devnet integration | 22, 24 |
| 31 | Storage and forum model, schema and migrations, repositories, FTS5 search, rate limits, Markdown subset and XSS corpus | 30 |
| 32 | Challenge, G1–G11 with the light client and account proof, sessions, CSRF and sign-in page with wallet and command-line flows | 15, 20, 28, 29, 31 |
| 33 | Forum and account interface, lists, topics, composition, replies, votes, reports, profiles, settings, export, deletion, moderation queue and log | 31, 32 |
| 34 | All pages in source English and Turkish, live network component, sitemap, hreflang, robots and English translation of the specification | 30, 33 |
| 35 | Translate interface, content and glossary into zh-Hans, hi, es, ar, fr, bn, pt-BR and ru. Verify right-to-left layout. | 34 |
| 36 | End-to-end verification and documentation, expanding the previous Task 28 to include community flows | All |

Changes to other tasks follow.

- **Task 24** puts design tokens in `packages/ui`.
- **Task 26** uses `verifiedAccount` in `packages/wallet` for balance verification.
- **Tasks 22–27** implement approved decision §19.2. Libraries return codes in place of Turkish messages. The network app reads strings from catalogs, initially en and tr. The CLI uses English.
- **Task 35** also translates the network app catalogs into eight languages and verifies its right-to-left layout under §19.2.
- **Task 36** also writes the deployment guide (`docs/community-deploy.md`).

## 18. Implementation choices

Implementers may decide how to organize module internals, style the CSS, select SQL indexes, name log fields and phrase error messages. They may write the page copy within the glossary and information architecture. All choices must respect the [K] decisions in this document.

## 19. Approved decisions

On 7 December 2026, the user approved these four points and the decisions in §20 as proposed, adding Russian to the language list.

1. **Languages.** Use en, zh-Hans, hi, es, ar, fr, bn, pt-BR, ru and tr (§11).
2. **Network app languages.** Translate the wallet, explorer, validators and benchmarks into the same ten languages. Default to English.
   - Users moving from the community to the wallet should keep their selected language.
   - Libraries return error codes in place of Turkish messages. The interface translates the codes into the user’s language. The CLI uses English. This changes the reference design’s original requirement for Turkish interface text.
   - This decision must precede Task 22 (wallet) to avoid removing hardcoded Turkish strings later. The sign-in popup also contains security warnings about the origin, phishing and the fact that signing in moves no funds.
3. **Account requirement.** Sign-in requires an on-chain account that has received test coins at least once. The security rationale appears in §8.2, G6. The alternative would require adding proofs of absence to the state tree, changing both the core protocol and the light client.
4. **Community channels.** Omit Discord, Telegram, X and GitHub links for now. They appear when configured.

## 20. Design decisions after independent review [K]

An independent reviewer assessed whether this document was ready to turn into a plan. The decision requiring user input appears in §19.2. The author proposed the following six decisions for confirmation or revision during approval.

1. **Scope.** Deliver installable software verified on a local devnet. Public launch comes later (§14).
2. **Chain resets.** Bind the community database to one chain_id. Use the reset command when changing chains (§14).
3. **Sign-in during a chain halt.** Headers can be at most 10 minutes old. Existing sessions continue. An administrator session command is available on the server host (§8.2).
4. **Account deletion.** Keep suspension and ban status in a tombstone row. Preserve posts under active reports and add permanent deletion for administrators (§10 and §13).
5. **Chinese search.** Handle two-character queries with a bounded scan (§10).
6. **Rate limits behind a proxy.** Use the `trustProxy` setting (§14).
