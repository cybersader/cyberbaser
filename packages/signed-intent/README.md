# @cyberbaser/signed-intent

What the owner's device signs before anything is published, and how the isolated publisher checks it on its own. Design: [Signed publish](../../docs/src/content/docs/design/signed-publish.mdx).

Pure: no I/O, no clock reads, no dependencies. `src/intent.js` also avoids `node:crypto`, so a browser or the Obsidian plugin can import it and hash with WebCrypto. `test/vectors.json` holds the conformance vectors every implementation must reproduce.

## Format v1 (frozen)

Any change to the rules below is a new version with a new domain line.

### Bytes and digest

```
bytes  = UTF-8( "cyberbaser.publish-intent.v1" + "\n" + canonicalJson(intent) )
digest = SHA-256(bytes)                      (32 bytes; providers sign this)
```

`canonicalJson`: object keys sorted by JavaScript string order, no whitespace, `JSON.stringify` string escaping, safe integers only (no floats, no `-0`), no lone surrogates. Unknown or missing members are refused, never ignored.

### Envelope (every kind)

| Member | Rule |
|---|---|
| `v` | `1` |
| `kind` | `publish`, `enroll`, `key-add`, `key-revoke`, `recovery-reset` |
| `publisher` | the publisher's Ed25519 public key, 64 lowercase hex. Returned by the publisher's `challenge` |
| `keyId` | the signing key, `[A-Za-z0-9._-]{1,128}`. `recovery` is reserved for `recovery-reset` and only it |
| `nonce` | from the publisher's `challenge`, base64url of 32 bytes (43 chars). One use |
| `issuedAt`, `expiresAt` | Unix milliseconds; `0 < expiresAt - issuedAt <= 900000`. Use the challenge's `expiresAt` or earlier |

### `publish`

```json
{ "v": 1, "kind": "publish", "publisher": "…", "keyId": "phone-1", "nonce": "…", "issuedAt": 0, "expiresAt": 0,
  "target": { "remote": "https://github.com/owner/vault.git", "branch": "main" },
  "base": "<40-hex commit the branch must still point at; the commit's only parent>",
  "commit": {
    "author":    { "name": "Owner", "email": "owner@example.invalid", "time": 1800000000, "tz": "+0000" },
    "committer": { "name": "Owner", "email": "owner@example.invalid", "time": 1800000000, "tz": "+0000" },
    "message": "Edit notes/a.md\n" },
  "changes": [ { "path": "notes/a.md",
                 "before": { "mode": "100644", "sha256": "<64 hex of the exact old bytes>" },
                 "after":  { "mode": "100644", "sha256": "<64 hex of the exact new bytes>" } } ] }
```

- `commit.message`: the exact commit message bytes, ending in `\n`, at most 4096 UTF-8 bytes.
- People: `name` and `email` non-empty, no `<`, `>` or control characters, no outer spaces; `time` Unix seconds; `tz` `±HHMM`.
- `changes`: 1 to 64 entries, sorted by `path` (JavaScript string order), no duplicates, no path that is a parent of another. `before: null` adds a file, `after: null` deletes one. Modes `100644` or `100755` only (no symlinks, submodules or trees). Paths are repository-relative, `/`-separated, no empty, `.`, `..` or `.git` segment, no backslash or control character, at most 1024 bytes.
- **The device hashes the bytes it shows the owner**; it never trusts a hash or diff from the node.

The publisher refuses unless the commit it imported from the node has headers exactly `tree`, `parent <base>`, `author <signed>`, `committer <signed>` (no `gpgsig`, `encoding`, `mergetag`), the message bytes are equal, and `git diff-tree -r` from `base` lists exactly the signed paths with the signed modes and SHA-256 of each blob.

### Owner key (inside `enroll`, `key-add`, `recovery-reset`)

```json
{ "keyId": "phone-1", "type": "ed25519", "publicKey": "<base64url, 32 bytes>", "label": "Phone" }
{ "keyId": "mac-passkey", "type": "webauthn", "publicKeySpki": "<base64url DER>", "rpId": "localhost",
  "origins": ["http://localhost:4319"], "label": "This computer" }
```

`label`: 1 to 64 bytes, no `<`, `>` or control characters. Small-order and non-canonical Ed25519 keys are refused.

### Other kinds (`subject` member)

| Kind | `subject` | Signed by |
|---|---|---|
| `enroll` | `{ "key": <owner key>, "proof": <base64url 32> }` | the new key itself (`keyId` = `key.keyId`) |
| `key-add` | `{ "key": <owner key> }` | an existing owner key |
| `key-revoke` | `{ "keyId": "<key to remove>" }` | an existing owner key; the last key cannot be removed |
| `recovery-reset` | `{ "key": <owner key>, "recoveryKey": <base64url 32> or null }` | the recovery key (`keyId: "recovery"`); replaces every owner key |

### Signatures

- **Ed25519 device key**: `{ "type": "ed25519", "signature": base64url(Ed25519(privateKey, UTF-8("cyberbaser.publish-approval.ed25519.v1\n") ‖ digest)) }`. Pure RFC 8032; `s` must be below the group order.
- **WebAuthn**: `navigator.credentials.get` with `challenge = digest`; send `{ "type": "webauthn", "clientDataJSON", "authenticatorData", "signature" }` (base64url). Checked: `type` is `webauthn.get`, challenge equals the digest, origin enrolled, not cross-origin, RP ID hash, user present and verified, ES256 (P-256) or EdDSA, a non-zero counter must increase.

### Enrollment of the first device

The publisher shows a one-time code (installer terminal, its own log, or its loopback-only QR page): `obsidian://cyberbaser-enrol?publisher=<64 hex>&code=<32-character code>` (the Obsidian plugin's link; any other client takes the same two values). Codes are Crockford base32 of 20 bytes in groups of four (`I`/`L` read as `1`, `O` as `0`). The device then:

1. creates its key and asks the node for a `challenge` (it relays to the publisher);
2. sets `proof = base64url(HMAC-SHA256(secret, "cyberbaser.enroll-proof.v1\n" + publisher + "\n" + canonicalJson(key)))`;
3. signs an `enroll` intent with the new key and sends `{ intent, approval }`;
4. checks the answer's `confirm = base64url(HMAC-SHA256(secret, "cyberbaser.enroll-confirm.v1\n" + publisher + "\n" + digestHex))`. Only the real publisher holds the secret, so a node that substituted its own code or publisher key cannot produce it; pin `publisher` only after this check.

Both screens then show the same fingerprint: the first 16 hex of SHA-256 of `canonicalJson(key)`, in four groups.

### Recovery code

24 characters (15 bytes) in the same alphabet, printed once by the installer. The publisher stores only the derived public key. `seed = HKDF-SHA256(ikm = code bytes, salt = publisher key bytes, info = "cyberbaser.recovery-key.v1", 32)`, Ed25519 from that seed, `keyId: "recovery"`. Type it only into a client the node does not serve.

### Publisher statements

Receipts and the signed key list: `Ed25519(publisher key, UTF-8("cyberbaser.publisher-statement.v1\n" + canonicalJson(body)))`, base64url. A device shows "Published" only on a receipt that verifies under the publisher key it pinned.

## API

`validateIntent`, `intentBytes`, `intentDigest`, `ed25519Provider`, `webauthnProvider`, `PROVIDERS`, `createNonceBook`, `admitApproval`, `checkCommit(git, intent, commit)`, `enrollProof`, `enrollConfirm`, `recoveryKeyFromCode`, `formatCode`, `parseCode`, `signStatement`, `verifyStatement`, `keyFingerprint`.

`bun test test` runs the vectors and unit tests; `bun test/make-vectors.js` regenerates the signed-intent vectors (only when the format version changes).

## Owner key ring v1 (I0)

`@cyberbaser/signed-intent/ring` and `@cyberbaser/signed-intent/webcrypto` use WebCrypto and do not import Node APIs. The existing signed-intent format and synchronous API above are unchanged. The owner-alpha publisher enforces this ring in `apps/owner-alpha/src/publisher/owner-ring.js`.

- Unsigned entry: `{ v: 1, ringId, seq, prev, kind, body, signer }`. The signing message is UTF-8 `cyberbaser.owner-ring.v1\n` followed by canonical JSON as defined above. The signed entry adds `signature` (unpadded base64url); the chain hash is lowercase hex SHA-256 of the **signed** entry framed with the same domain. Genesis has `seq: 0`, `ringId: null`, and `prev: null`. All later entries have the genesis hash as `ringId`, the previous signed entry hash as `prev`, and an unbroken `seq`.
- Device keys are exactly `{ type, publicKey }` with canonical unpadded base64url key bytes. `signer` is lowercase hex SHA-256 of the canonical JSON for that typed key. The built-in `ed25519` authenticator uses a 32-byte raw public key and a pure 64-byte signature over the signing message. It proves possession only. Recovery keys are always raw Ed25519, with `type: "ed25519"` included when computing their signer ID. Browser passkeys are not ring keys. The name `siteScope` is reserved for a future version; it **must be absent** in v1.
- The policy is exactly `{ approvalStrength, ringChangeStrength, requireLocalUnlock, recoveryWaitMs, sites }`. Both strengths admit `device` (default) or `proven-unlock`. `requireLocalUnlock` is a required boolean, on by default, enforced by the installed client before it uses its device key; it is not a server-verifiable proof. The site list is strictly sorted and unique, using the lowercase hex public keys of the sites' gatekeepers. All ring devices cover all listed sites. The wait is a positive integer in milliseconds (default 259,200,000). A change that lowers a strength, turns off local unlock, shortens the wait or adds a site needs the current ring-change strength. Lowering approval strength also needs the old approval strength. Any active device can tighten the policy. No unsigned unlock flags are accepted.

| Kind | Exact body | Signer |
|---|---|---|
| `genesis` | `{ device, recoveryKey, policy }` | First device |
| `add-device` | `{ device }` | Active device, at current ring-change strength |
| `remove-device` | `{ keyId }` | Active device, at current ring-change strength; cannot remove the last device |
| `policy` | The full new policy | Active device, with the strength rule above |
| `recovery-start` | `{ device, recoveryKey }` (both fresh) | Current recovery key |
| `recovery-cancel` | `{ start }` (hash of pending start) | Any active device, regardless of configured strength |
| `recovery-complete` | `{ start }` (hash of pending start) | Replacement device, after the snapshotted wait |

`verifyRing(history, { anchor, now, recoveryObservations })` folds the full chain from genesis into a frozen `{ ok: true, state }` or a refusal `{ ok: false, code, at? }` (`at` is the zero-based input position). `anchor` is a trusted `{ ringId, seq, hash }`; `null` explicitly permits an unpinned bootstrap, but does not authenticate the first device. An exact pinned history can be reread; duplicate entries inside a history, stale heads and competing chains cannot advance it. A fork refusal is not itself cryptographic evidence that both branches had valid signatures. Picking, protecting and atomically advancing the anchor are host duties. Rollback of the trusted checkpoint itself cannot be detected by this package.

The host passes trusted `now` (epoch milliseconds) and, for prior starts, a local `Map<startHash, firstObservedAt>`. Persist a verified start's observation alongside the anchor before admitting a later completion. The wait uses the policy in force at the start. A `start` and `complete` first seen in one batch cannot pass the wait. Clocks and observation records are not accepted from carriers or signed entries. For a new verifier without observation history, completed recoveries need a separately designed trusted handover. Completion replaces all device keys and the recovery key, not the signed policy. Cancellation clears the pending request, not the kit; the kit cannot undo the cancellation but can start a new wait. Removed keys and former kits cannot be reused.

`createRingVerifier({ authenticators })` accepts a trusted local registry of additional providers. Each validates its public key bytes and derives strength from a cryptographic proof over the exact signing message. The built-in Ed25519 provider is the only production implementation in I0. A provider failure or an unrecognized key type fails closed. Do not enable proven unlock without a capable, enrolled device.

[Plain-JSON ring vectors](test/ring-vectors.json) include signed entries, canonical preimages, hashes and expected folds and refusals. From the repository root, run `heavy-run --express -- node --test packages/signed-intent/test/ring.test.js` or `heavy-run --express -- bun test packages/signed-intent/test/ring.test.js`. With the plugin and docs test dependencies and Playwright Chromium already installed, `heavy-run --express -- bun apps/obsidian-cyberbaser/test/harness/run-identity-browser.js` checks the same vectors and the unchanged signing bytes in a browser-target bundle.

## Admin intents v1

`src/admin-intent.js` (WebCrypto only) is what the server administrator's ring device signs to manage a server's sites from the Obsidian plugin: `site-add`, `site-pause`, `site-resume`, `owner-invite` and `owner-invite-revoke`. Members are exactly `v`, `kind`, `admin` (site 1's gatekeeper identity), `keyId` (the ring device key ID), `nonce` (a one-use challenge from site 1's node), `issuedAt`, `expiresAt` (at most 5 minutes later) and `subject`. The device signs `cyberbaser.admin-intent.v1\n` plus canonical JSON with Ed25519, no prehash. This domain differs from publish approvals, so neither can verify as the other, and no admin kind is a publish intent.

`admitAdminIntent` admits a request against a verified ring state: the ring must cover `admin`, the ring change strength must be `device`, the signer must be an Ed25519 ring device, and the nonce is consumed only after a valid signature. During a pending recovery the caller must also pass `recoveryObserved: true`, which it may do only when the gatekeeper's checkpoint holds a trusted observation of that recovery start, as publish admission requires. `owner-invite-revoke` also closes the added site's open first-device claim. `owner-invite` carries `sealTo`, a one-use P-256 public key; the added site's gatekeeper returns its first-device claim sealed to it (`sealFor` / `openSealed`: ECDH, HKDF-SHA256, AES-256-GCM, bound to the intent digest). `test/admin-vectors.json` holds deterministic vectors; regenerate with `bun test/make-admin-vectors.js`.

## Site 1 admin enrollment v1

Import `@cyberbaser/signed-intent/admin-enrollment` for the WebCrypto-only module. The package root also exports it but includes server-only code. These primitives do not open a listener, authorize genesis, verify an ID token or WebAuthn ceremony, or persist state. See the [design](../../docs/src/content/docs/design/admin-enrollment.mdx) and the synthetic golden cases in `test/admin-enrollment.test.js`.

- Use `parseEnrollmentJson` on bounded canonical JSON bytes **before** a normal transport parser discards duplicate names. The `validate*` functions throw on malformed objects and return frozen copies. Framing uses `enrollmentFrame` and `enrollmentHash`. Signers take Ed25519 private `CryptoKey`s. Publisher, host and auth-service pins are lowercase public-key hex, pairing keys padded standard base64, ring keys and signatures unpadded base64url.
- `verifyEnrollmentGenesis` checks the signed root for begin. Derive `C.digest` with `enrollmentDigest(T)` and `{ D, B, display }` with `enrollmentBinding(T, C)`. `verifyEnrollmentProofs` rechecks that root, both signatures from `signEnrollmentProofs`, the signed context and trusted `installationId`, `publisher`, `policyDigest`, `nodeId`, `clientEndpointId`, `kind` (`oidc` or `passkey`) and `now`. Use the stored candidate again at commit.
- For the publisher socket use **`signEnrollmentStatement` and `verifyEnrollmentStatement`** (the existing `signStatement` bytes). Supply the expected `statementKind`, full independent `B`, pins and, for review, `ref`. Verify the local candidate before signing. The detached `signEnrollmentReview` and `verifyEnrollmentReview` use `cyberbaser.admin-enrollment.review.v1` only. Never accept them as substitutes for a socket statement.
- `oidcNonce`, `creationChallenge` and `assertionChallenge` take exactly the documented hash inputs. `verifyRegistrationGrant` requires the pinned `hostPublicKey`, locally reconstructed `expected` grant, `T`, `C` and `now`. Compare its returned `grantHash` with the durable approval at decision. The short `registrationCode` and grouped binding are for display, not admission.
- `P.head` is the full `{ ringId, seq, hash }` checkpoint. `admitSite1PairRequest` requires trusted `ring` state, installation, publisher, both endpoints, connection `challenge`, `now`, `signature` and `possession`. Under the lock, `consume(nonce, digest, P)` must match the original challenge and deadline and durably spend both nonce and digest before returning `true`. Only then call `signSite1PairReceipt` on the admitted `P`. `verifySite1PairReceipt` checks the live connection, possession and trusted head; the node still owns replay, conflicts and revocation at installation.
- `admitConsoleCertificate` spends the certification challenge once. Bind `principal` and `authEpoch` as opaque 32-byte base64url values, `credentialIdHash` and `cosePublicKeyHash` as SHA-256 hex over the respective bytes. The auth service must match the live credential, session and revocation state. `admitConsoleRead` rechecks that certificate against the current ring and exact origin, RP and epoch, verifies the separate pinned `authPublicKey` and spends a fresh nonce for one `redacted-status` read. Neither certificate nor read is an admin intent.
