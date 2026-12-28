# YGG1 encryption format

Status: version 1.18 (folders, contracts release 1.83.0), on version 1.17 (no passkeys), version 1.16 (the server as an admin of open projects), version 1.15 (what former admins signed, and restored open projects), version 1.14 (pipelines and server-started jobs), version 1.13 (data passwords), version 1.12 (processor claims), version 1.11 (the server admits members of open projects), version 1.10 (open projects), version 1.9 (process log, contracts release 1.37.0), version 1.8 (derived series, contracts release 1.28.0), version 1.7 (contracts release 1.24.0), version 1.6 (contracts release 1.22.0), version 1.5 (contracts release 1.10.0), version 1.4 (contracts release 1.5.0), version 1.3 (G2 review round 1, contracts release 1.4.0), version 1.2 (G2 pre-review, contracts release 1.3.0), version 1.1 (`specs-v1.1.0`) and version 1 frozen at gate G1 (`specs-v1.0.0`); contracts release 1.2.0 added small-object types (labelmap and review drafts, §10.5 and §10.6; the export types of §4) without changing any layout. Part 1 (§1–§9) covers data encryption: object keys, the asset container, small objects and HPKE key sealing. Part 2 (§10–§16) covers key management: identity keys, key bundles, project epochs and the wrap chain, the signed project log and safety codes.

**Version 1.1** stops the operator from forging, moving or rolling back encrypted content, and binds a processor's keys and outputs to the real project (internal review findings M2 and H2). It adds, without changing any version 1 layout:

- **key modes by writer** (§2.3): `sealed` only for what processors write; readers reject it for every member-written kind;
- **context-bound small objects** (§4.1): small-object version 2, whose AAD binds the parent row, the annotation target and task, or the project, and a per-row revision of entity metadata;
- **bound grants and processor wraps** (§6.1): purposes `bound-object-key-grant` and `bound-epoch-key`, whose `info` ends with the project's log root;
- **processor output signatures** (§6.2): the processor's Ed25519 key signs every object it writes;
- **trust anchors** (§14.2): a processor replays the log against a root or an admin key obtained out of band;
- **job parameters** (§4.2): derived keys for members' parameters, and `parametersHash` as an HMAC under that key (review finding L20).

Data written under version 1 stays readable where §2.3 and §4.1 allow it; the applications adopted 1.1 in Phase 1b.

**Version 1.2** closes three gaps found by the G2 cryptography review (`docs/security/g2-pre-review-2026-10.md`), again without changing any layout:

- **project safety codes** (§15.1, G2-H1): a safety code compared within a project binds the project's log root, so comparing codes detects a forged history that lists the real members' real keys; re-pinning a root after an alert needs one (§14.2);
- **export-bound grants and parameters** (§4.3, §6.1, G2-H2): the purpose `export-key-grant`, whose `info` ends with the root and the export ID, and the context-bound type `bound-export-parameters`, bound to the export and its destination, so a server cannot replay an export's grants or parameters into another export, nor send them to another destination;
- **job-bound parameters** (§4.2, G2-L3): the context-bound type `bound-job-parameters`, bound to the job, so a server cannot attach one job's parameters to another.

Jobs and exports get client-chosen IDs (§7) for this. The 1.1 types and purpose (`job-parameters`, `export-parameters`, `bound-object-key-grant` for exports) stay defined so that what was written before can be read; §4.2, §4.3 and §6.1 say who MUST refuse them. The version 1 functions of both reference implementations refuse the context-bound types (`invalid-argument`), and the 1.0 small-object vectors use only version 1 types since 1.1 (§9).

**Version 1.3** answers the first round of the external G2 review (`docs/security/g2-review-1.md`). Binding a request to its export or job (1.2) does not say who made it: anyone can seal a key to a worker's public key. Version 1.3 authenticates intent, again without changing any layout of 1.0 to 1.2:

- **signed export statements** (§6.3, R1-H1): the admin who creates an export signs its ID, worker, destination, days and parameters, and an export worker refuses an export whose statement no admin of its replayed log signed, so a server can neither send a `worker` export to `host` nor choose its parameters;
- **signed job statements** (§6.3, R1-M3): the member who triggers a job signs its ID, processor, targets, parameters and key grants, and a processor refuses a job without one, so a server can no longer make up a job or its inputs;
- **output signatures, version 2** (§6.2, R1-M3): the processor's signature binds the hash of the statement it worked under;
- **one ID namespace per log** (§14.1, R1-M2): replay rejects a user, invitation or processor ID the log already used for another kind, so a `removal` names one thing;
- **outputs after a removal** (§6.2, §14.1, R1-L2): replay records the epoch at a processor's removal, and readers reject that processor's outputs of a later epoch (outputs sealed to the removal epoch or an earlier one keep verifying: §6.2, R2-L1);
- clarified after the review's second round, text only (`docs/security/g2-review-2.md`): a full-project processor refuses any granted input (§6.3 step 2, R2-M1), and what the removal rule does not reject (§6.2, R2-L1);
- notes, text only: what a project safety code checks and what it cannot (§14.2, §15.1, R1-M1), a key change does not rotate the epoch (§14.3, R1-L3), local stores keep kinds apart (§10.1, §10.2, R1-L11, R1-I2), and corrected byte counts (§1, §4, §6.1, §8, §13.1, R1-I7).

**Version 1.4** (owner decision of 11 October 2026) makes the email code the only thing a person needs to sign in, with nothing to write down:

- **recovery codes are withdrawn** (§11.2, §11.3): the `recovery` slot kind, its slot key and the small-object type `key-slot-recovery` are gone, and an encoder of §11.5 MUST reject the kind. Keys unlock on trusted devices (`device` slots) and with passkeys; a person who lost both starts over with a new identity (§10), which project admins accept only after comparing a safety code (§14.3). This is the one change of 1.4 that is not additive: there is no compatibility path (no installation held real data; development databases are reset);
- **device approval** (§11.6): a trusted device hands the bundle key to a new device of the same account through the server, after the person compares a 6-digit code on both, with the HPKE purpose `device-approval` (§6.1); the new device then adds its own device slot as a signed bundle update (§11.5).

**Version 1.5** adds, without changing any layout of 1.0 to 1.4, the messages of an **interactive session** (§4.4): a processor job kept open while a member works, whose messages both ways (a member's prompts, the processor's masks) are context-bound small objects of the new type `session-message`, under a key derived from the job's parameters' key, bound to the job, the sender and each message's place in the sender's order.

**Version 1.6** adds, without changing any layout of 1.0 to 1.5, **signed snapshot statements** (§6.4): the admin who freezes a dataset release signs the objects and annotation revisions it holds, its manifest version, whether consensus was applied and its sealed notes, with the new domain string `"YGG1-SNAPSHOT"`, so a server can neither add, drop nor swap anything a snapshot names without the readers noticing.

**Version 1.7** adds, without changing any layout of 1.0 to 1.6, **annotation signatures** (§6.5): the member who writes an annotation revision signs it with their identity's Ed25519 key, over its author, annotation, revision, epoch, target and task, consensus rule, the annotations it was derived from and its sealed payload, with the new domain string `"YGG1-ANNOT"`, so a reader can tell who wrote each revision whatever the server's plaintext columns say. Replay (§14.1) now keeps the keys a key change or a removal **retired**, with the epoch current then, so that a member's earlier annotations keep verifying after they started over or left. Members' revisions written before 1.7 carry no signature: readers show them as not verified.

**Version 1.8** (owner decision of 16 October 2026: processors that write new series, spec §10) adds, without changing any layout of 1.0 to 1.7, **derived series**: a processor may write a series row (and the assets in it) next to the series it derived it from. Its metadata and its assets' metadata are `entity-meta` small objects (§4.1, unchanged encodings: the series bound to its study, each asset to the series) under `sealed` keys (§2.3), and the processor signs them with the new output type `entity-meta` (§6.2), besides each asset container's `asset` signature. A derived series is therefore reached through its own bound and signed metadata, not through a payload that names it (the note of §6.2).

**Version 1.9** (owner decision of 25 October 2026: the process log, spec §12) adds, without changing any layout of 1.0 to 1.8, the context-bound small-object type `annotation-log` (§4.1): a batch of a member's process log, under a key derived from the epoch secret and the batch's ID like every member-written object (§2.1), bound to the project, the annotation session it was recorded in and its place among that session's batches, so a server can neither move a batch to another session nor reorder or relabel a session's batches.

**Version 1.10** (owner decision of 25 October 2026: open projects, spec §8) adds, without changing any layout of 1.0 to 1.9, the record type **`escrow`** (§13.3): an admin's statement, made before the project's first epoch and never undone, that the project is **open**, that is not end-to-end encrypted. It names the server's X25519 escrow key, and from then on every epoch key is also wrapped to that key with purpose `bound-epoch-key` (§6.1, §12.3), so the server can hand the project key to members itself. A log without an `escrow` record before its first `epoch` record can never get one (§14.1), so a server cannot turn an end-to-end encrypted project into an open one: a client wraps to the escrow key only when the log it verified says so.

**Version 1.11** (owner decision of 28 October 2026: in an open project the server admits members without an admin's browser, spec §8) adds, without changing any layout of 1.0 to 1.10, two record types (§13.3), both only in an open project:

- **`escrow-signer`**: an admin names the server's Ed25519 key, once;
- **`escrow-admission`**: the server admits the invitee of a pending, admin-signed invitation with the invitee's keys, as a `member-key` record with an invitation does. Its signer field is the project ID, and replay verifies it under the log's escrow signer (§14.1). It can admit only whom an admin invited, with the role the admin chose, never an admin, and never changes a member's keys: the admin set and key changes stay admin-signed (§14.3).

In an open project a member's removal no longer needs a rotation (§12.5): the server holds the epoch key anyway. A log without an `escrow` record can hold neither type, so a client accepts a server-signed admission only when the log it verified says the project is open, never on the server's word, and an end-to-end encrypted project keeps every guarantee of 1.10.

**Version 1.12** (owner decision of 4 November 2026: processors an installation runs are registered from the manifest and collect their own tokens, spec §10) adds, without changing any layout of 1.0 to 1.11, **processor claims** (§6.6): a processor signs, with its Ed25519 key, the server's origin, both its public keys and the time, with the new domain string `"YGG1-CLAIM"`, and the server hands it the tokens of the registrations that name those keys. The claim proves only that the caller holds the processor's keys; it adds no trust in the log, which the processor still anchors as §14.2 says.

**Version 1.13** (owner decision of 28 November 2026: a data password opens the keys on any browser; contracts release 1.62.0) adds, without changing any layout of 1.0 to 1.12, the slot kind **`password`** (§11.2, §11.3): the bundle key under a key derived from the person's password with Argon2id, so a new device unlocks with the password instead of another device's approval (§11.6, which stays). Bundle updates (§11.5) encode it like the other kinds, with no credential ID. Changing the password replaces the slot; the bundle key, and so everything it opens, stays the same. A server that stores a password slot can try to guess the password offline: the cost of Argon2id (§11.3) is what slows it down, and clients SHOULD require long passwords (the reference web app: 12 characters).

What was written before 1.4 stays readable, except bundles with recovery slots. What was written before 1.3 stays readable too: version 1 output signatures keep verifying (§6.2), and nothing of 1.0 to 1.2 changes meaning. Exports and jobs created before 1.3 carry no statement, so export workers and processors refuse them; they run again when created or triggered again, as unbound parameters did in 1.2. A log that uses one ID for two kinds no longer replays; honest clients draw invitation and processor IDs at random (§7), so only a server could have made one.

**Version 1.14** (owner decision of 29 November 2026: a project's processors leave its manifest, and in an open project the server starts automatic jobs; contracts release 1.63.0) adds, without changing any layout of 1.0 to 1.13:

- the record type **`pipeline`** (§13.3): `version` u32 and `sha256` hash, exactly as a `manifest` record, publishing a version of the project's pipeline document (`specs/pipeline/v1`), which says which processors run, when, what they read and write, and how their labels map onto the tasks. The log state gains `pipeline` (§14.1). Once a log has one, a `processor` record's `entryId` names a pipeline step rather than a manifest entry; before it, the manifest's `processors` entries play that role, so older logs keep their meaning. Admins sign it, so a server can no more attach a processor through the pipeline than through the manifest;
- **server-started jobs** (§6.3): in a log with an escrow signer (1.11), a job statement whose `signer` is the project ID verifies under the escrow signer's key. The server, which in an open project holds every epoch key through its escrow (§12.3), so creates the jobs members' clients would create, granting each processor only that job's inputs as a member would. An end-to-end encrypted log has no escrow signer, so there only members start jobs.

**Version 1.15** (23 December 2026; contracts release 1.76.0) adds, without changing any layout of 1.0 to 1.14 and with every earlier vector unchanged, reader rules for signatures and logs that outlive what they depended on:

- **former admins** (§14.1): the log state gains `formerAdmins`, the keys that stopped being an admin's with how far each reached. A snapshot statement (§6.4) and a migrated annotation (§6.5) keep verifying when their signer was an admin at the time, whatever became of them since. Before, a dataset release and the annotations an admin's manifest edit carried over stopped verifying once that admin left, was demoted or started over;
- **waiting releases of an open project** (§6.3): there an export statement of a former admin verifies too. In an end-to-end encrypted project it still does not;
- **restored open projects** (§14.2): a client or processor takes the history of an open project again when it went back, as after a restore from a backup. An end-to-end encrypted project's still raises the alert.

A reader of an earlier version refuses what these rules accept and accepts nothing they refuse.

**Version 1.16** (owner decision of 23 December 2026: in a server-encrypted project nobody waits for another person) adds, without a new record type and without changing any layout, **the server as an admin of an open project's log** (§13.4): the member whose ID is the project's own, bound with the keys the log's `escrow` and `escrow-signer` records name. An admin's client makes it one with two ordinary records, or it founds the log itself. From then on it signs, as any admin does, what a member would otherwise wait for. Replay gains one check (§14.1): a log in which the project's ID is a member and which is not open, or names other keys, is refused. Implementations of 1.0 to 1.15 accept every log 1.16 accepts, so no client or processor has to be updated first; they lack only that check. An end-to-end encrypted log can never have the server as a member.

**Version 1.17** (owner decision of 24 December 2026: no passkeys) withdraws the `passkey-prf` slot kind (§11.2): its slot key and the small-object type `key-slot-passkey-prf` are gone, and no client makes or opens one. Keys unlock with the data password (`password` slots), on trusted devices (`device` slots) and by another device's approval (§11.6). Nothing else changes: a slot stored before is still encoded and signed as part of the stored keys (§11.5), until a client or the server's upgrade removes it, which the reference server does only for accounts that have a data password.

**Version 1.18** (owner decision of 28 December 2026: folders of patients) adds, without changing any layout, the entity kind **`folder`** (§2.3, §4.1): the `enc_meta` of a folder row, its name, written by members and bound, like a patient's, to the project alone. A folder is no annotation, job or statement target.

Reference implementations: `packages/crypto` (TypeScript) and `yggdrasil_processor.crypto` in `sdk/python-processor` (Python). The Python SDK implements what a processor needs: all of part 1 (version 1.1 included), and from part 2 the signed log (§13–§14) with its trust anchors, epoch secrets and the wrap chain (§12); it also verifies bundle updates (§11.5) for the server, and signs records (`sign_record`) for the server's `escrow-admission` (1.11); it signs processor claims and verifies them for the server (1.12). Test vectors: [`vectors/`](vectors), described in §9, §9.1 and §16.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## 1. Conventions and primitives

- `‖` is byte concatenation. `u8`, `u32be` and `u64be` are unsigned integers of 1, 4 and 8 bytes, big-endian.
- `"text"` is the ASCII encoding of `text`, without a terminator.
- **Object IDs** are UUIDv7 (RFC 9562). In this format an ID is its 16 bytes in network order. Implementations MUST reject IDs that are not version 7 with the RFC 9562 variant.
- **Epochs** are integers from 1 to 2³²−1 (common/v1 `Epoch` sets the minimum; G1 adds the maximum).

| Name | Primitive | Source |
| --- | --- | --- |
| AEAD | XChaCha20-Poly1305 (`crypto_aead_xchacha20poly1305_ietf`): 32-byte key, 24-byte nonce, 16-byte tag | libsodium |
| `H` | SHA-256 | WebCrypto (TS), pyca `cryptography` (Python) |
| `PRF` | keyed BLAKE2b with a 32-byte output (`crypto_generichash`) | libsodium |
| HPKE | RFC 9180, §6 | `@hpke/*` (TS), pyca `cryptography` (Python) |
| `HKDF` | HKDF-SHA256 (RFC 5869) with a 32-byte output; an empty salt means the RFC default | WebCrypto (TS), pyca `cryptography` (Python) |
| `SIG` | Ed25519 (RFC 8032, pure), libsodium's strict verification | libsodium (TS), PyNaCl (Python) |
| AES-GCM | AES-256-GCM with a 12-byte IV and a 16-byte tag, for device slots (§11.2) and the index cache (§10.3) | WebCrypto |

Nothing else is used. Random bytes come from the platform CSPRNG (`randombytes_buf`, `crypto.getRandomValues`, `os.urandom`).

## 2. Object keys

Every encrypted object has its own 256-bit **object key**. The key protects the object's container (§3) and its small objects (§4), for example an asset's bytes and its `enc_meta`. Each object row records the epoch and the key mode under which its key is obtained:

| Key mode | Code | Written by | Key |
| --- | --- | --- | --- |
| `derived` | 1 | members | `K = PRF(key = S_e, msg = "YGG1 object-key" ‖ objectId)`, §2.1 |
| `sealed` | 2 | processors | 32 random bytes, HPKE-sealed to the epoch public key `pk_e` with purpose `object-key` (§6) |

### 2.1 Derivation

`S_e` is the 32-byte secret of epoch `e`, derived from the epoch private key `sk_e` (§12.2). The object key is

```
K = BLAKE2b(outlen = 32, key = S_e, message = "YGG1 object-key" ‖ objectId)
```

The message is 15 + 16 = 31 bytes. Because `S_e` differs per epoch, a key derived for one epoch never opens an object of another.

### 2.2 Sealed keys

A processor draws `K` at random and seals it with HPKE to `pk_e` (§6, purpose `object-key`, subject the object ID, epoch `e`). The sealed key is stored in Postgres next to the object, never inside a blob, so it can be deleted without touching object storage. Since version 1.1 the processor signs the sealed key with the object (§6.2), so a sealed key is never re-sealed: readers of a later epoch open it through the wrap chain (§12.4).

Anyone can seal a key to the public `pk_e`, the operator included. A sealed key therefore proves nothing about who wrote the object; only the output signature of §6.2 does.

### 2.3 Key modes by writer (1.1)

Every object has one writer, which its row records in plaintext (spec §4: the author of an annotation revision, the job that uploaded a derived asset, the member who uploaded a source asset). The writer fixes the key mode:

| Object kind | Written by | Key mode |
| --- | --- | --- |
| `patient`, `study`, `series` (their `enc_meta`) | members | `derived` |
| `series` (its `enc_meta`) | processors (derived series, 1.8) | `sealed` |
| `asset` (container and `enc_meta`) | members (source assets) | `derived` |
| `asset` (container) | processors (derived assets) | `sealed` |
| `asset` (container and `enc_meta`) | processors (the assets of a derived series, 1.8) | `sealed` |
| `folder` (its `enc_meta`, 1.18) | members | `derived` |
| `annotation` (a revision's payload) | members | `derived` |
| `annotation` (a revision's payload) | processors | `sealed` |
| `job-log` (log lines and failure details; an export's too) | processors (export workers included) | `sealed` |
| `manifest-text`, `audit-reason`, `project-secret`, `project-text`, `export-parameters`, `bound-export-parameters`, `export-link` | members | `derived` |

A reader MUST reject (`rejected`) an object whose key mode is not the one its kind and writer admit: above all `sealed` for every member-written kind, and any kind a writer of that sort never writes (a processor's `patient`, a member's `job-log`). A reader MUST NOT trust a `sealed` object before its output signature (§6.2) verifies against a processor of the replayed log. Job parameters (`job-parameters`, `bound-job-parameters`) are not in the table: their key is granted to the processor (§6.1) and never stored under an epoch; since 1.1 a member derives it from the epoch secret (§4.2).

A processor is such a reader for its inputs (1.3, review finding R1-M3): it applies the table to every object of a job, so a member-written patient, study, series, source asset or annotation under a `sealed` key is refused, whatever the server says of it. A `sealed` asset or annotation it reads as a processor's output is trusted only once its output signature verifies (§6.2).

## 3. Asset container

An asset is split into chunks of `C = 65536` plaintext bytes, each sealed with the AEAD. The container is the header followed by the sealed chunks, with nothing in between and nothing after.

### 3.1 Header

The header is exactly 37 bytes:

| Offset | Size | Field | Value |
| --- | --- | --- | --- |
| 0 | 4 | magic | `"YGG1"` (`59 47 47 31`) |
| 4 | 1 | version | `u8` 1 |
| 5 | 1 | key mode | `u8` 1 (`derived`) or 2 (`sealed`) |
| 6 | 4 | epoch | `u32be`, 1 to 2³²−1 |
| 10 | 4 | chunk size `C` | `u32be` 65536 |
| 14 | 8 | plaintext length `L` | `u64be`, 0 to 2⁵³−1 |
| 22 | 15 | nonce prefix `P` | random, drawn once per asset |

`hh = H(header)` is the SHA-256 of the 37 header bytes. A reader MUST reject a header whose magic, version, key mode, epoch, chunk size or plaintext length is outside these values. Version 1 fixes `C` at 65536; the field is recorded so a reader can compute offsets from the header alone.

The asset ID is not in the header: it comes from the asset row and is bound through the AAD.

### 3.2 Chunks

- **Count:** `n = max(1, ⌈L / C⌉)`. An empty plaintext is a single empty final chunk. When `L` is a non-zero multiple of `C`, the last chunk is full; there is no extra empty chunk.
- **Plaintext of chunk `i`:** bytes `[i·C, min((i+1)·C, L))`, so every chunk is `C` bytes except the last, which holds `L − (n−1)·C` bytes.
- **Last flag:** `last_i = 1` if `i = n − 1`, else 0.
- **Nonce:** `N_i = P ‖ u64be(i) ‖ u8(last_i)` (15 + 8 + 1 = 24 bytes).
- **AAD:** `A_i = "YGG1" ‖ hh ‖ assetId ‖ u64be(i) ‖ u8(last_i)` (4 + 32 + 16 + 8 + 1 = 61 bytes).
- **Sealed chunk:** `c_i = AEAD.encrypt(K, N_i, A_i, plaintext_i)`, which is `|plaintext_i| + 16` bytes (ciphertext ‖ tag).

The AAD binds every chunk to the exact header, the asset and its position. Changing any header field, reordering or swapping chunks (within or across assets), dropping the tail or moving the last flag all make authentication fail or the length checks below fail.

### 3.3 Offsets and range reads

With `T = 16` and header length `h = 37`:

- chunk `i` starts at byte `h + i·(C + T)` of the container and is `|plaintext_i| + T` bytes long;
- the container is exactly `h + L + n·T` bytes;
- the plaintext range `[a, b)` with `0 ≤ a < b ≤ L` lies in chunks `⌊a / C⌋` to `⌊(b − 1) / C⌋`, and byte `x` of the plaintext is byte `x mod C` of chunk `⌊x / C⌋`.

Offsets of a container near the largest `L` (2⁵³ − 1) exceed 2⁵³, which an implementation computing in IEEE doubles (the TypeScript one) does not represent exactly (note, 1.3; R1-I7). Such an asset (eight pebibytes) is far beyond what any deployment stores; a reader MAY refuse a header whose container length `h + L + n·T` exceeds 2⁵³ − 1 (`malformed`).

A viewer fetches the header (bytes 0–36) once, then only the chunks it needs, with HTTP Range requests. It decrypts each chunk on its own (§3.4). Every released chunk is authentic, belongs to this asset and sits at the stated position; a truncated container is detected because the header fixes `L` and the reader computes `last_i` from it.

### 3.4 Decryption

To decrypt chunk `i` of a container with key `K` and asset ID `id`, a reader MUST:

1. parse and check the header (§3.1);
2. reject `i ≥ n`, and reject a sealed chunk whose length is not `|plaintext_i| + 16`;
3. compute `N_i` and `A_i` from the header, `id`, `i` and `last_i`, and open `c_i`.

To decrypt a whole container, a reader MUST check the header, then check that the container is exactly `h + L + n·T` bytes (this rejects truncation and trailing bytes), then open every chunk in order. It MUST return either all `L` bytes or an error.

### 3.5 Encryption

A writer MUST know `L` before it emits the header. It draws `P` at random, emits the header, then seals and emits chunks as the plaintext arrives; it never needs to hold more than one chunk. It MUST fail if the plaintext it receives is not exactly `L` bytes. A writer MUST NOT reuse `P` with the same key, and MUST NOT encrypt two different plaintexts under the same asset ID.

## 4. Small objects

Entity metadata (`enc_meta`), annotation payloads, encrypted manifest text, audit reasons and similar short values are **small objects**: one AEAD message under the object key.

```
smallObject = u8(1) ‖ nonce ‖ AEAD.encrypt(K, nonce, A, plaintext)
A = "YGG1" ‖ u8(len(type)) ‖ type ‖ objectId ‖ u32be(revision)
```

- `nonce` is 24 random bytes, drawn for every encryption.
- The leading byte is the small-object version, 1. A reader MUST reject any other value and any input shorter than 41 bytes (1 + 24 + 16). Version 2, for the context-bound types, is §4.1.
- `type` names what the object holds (table below), 1 to 32 bytes of `[a-z0-9-]`. Since `A` is then 4 + 1 + `len(type)` + 16 + 4 = 26 to 57 bytes, it never equals a 61-byte chunk AAD (1.3 corrects the count, which 1.2 gave as 25 to 57; review finding R1-I7).
- `revision` is the annotation revision for annotation payloads and 0 for every other type.

| `type` | Holds | Object ID |
| --- | --- | --- |
| `entity-meta` | `enc_meta` of a patient, study, series, asset or folder (1.18) | the row's ID |
| `annotation-payload` | an annotation revision's payload (`urn:ygg:schema:annotation:payload:1`) | the annotation ID; `revision` from the envelope |
| `manifest-text` | an encrypted manifest `Name` or `Text` field (specs/README.md) | the field's `id` |
| `audit-reason` | the free-text reason of an audit event | the `id` of its `EncryptedText` |
| `project-secret` | a project secret's value, such as the key of the de-identification UID mapping | the `id` of its `EncryptedText` |
| `project-text` | a project's encrypted `protocol` or `notes`; since 1.6 a snapshot's name and notes (§6.4, JSON `{"name", "notes"}`); since contracts 1.56.0 (no layout change) a release's title, sealed for its admins (`specs/export/api-v1.md` §3); a project's setup draft, kept for its admins (the reference server's, not part of this format; JSON `{"format", "manifest", "encryptText"}`, with an optional `"note"`) | the `id` of its `EncryptedText`; for a snapshot's, the snapshot's ID; for a setup draft, the project's ID |
| `job-parameters` | a processor job's parameters, UTF-8 JSON (`specs/processor/api-v1.md` §2), as written before 1.2 (§4.2) | the `id` of its `GrantedPayload` |
| `bound-job-parameters` | a processor job's parameters since 1.2, bound to the job (§4.2) | the `id` of its `GrantedPayload` |
| `job-log` | a job log line or a job's error details (`urn:ygg:schema:processor:api:job-log-entry:1`); also an export's failure details and an export worker's note of where it stored an archive (`specs/export/api-v1.md`) | the line's or the failure's `id` |
| `export-parameters` | an export's parameters, UTF-8 JSON (`specs/export/api-v1.md` §2), under a key derived like a member's object key and granted to the export worker, as written before 1.2 (§4.3) | the `id` of its `GrantedPayload` |
| `bound-export-parameters` | an export's parameters since 1.2, bound to the export and its destination (§4.3) | the `id` of its `GrantedPayload` |
| `export-link` | an export's download link token (and, for a protected link, its code on a second line), sealed for the project's admins (`specs/export/api-v1.md` §2) | the export ID |
| `key-bundle` | a user's identity private keys (§11.1) | the user ID |
| `key-slot-device` | the AAD of a device slot, which uses AES-GCM rather than the AEAD (§11.2) | the slot ID |
| `trust-store` | a client's local trust state, under the trust-store key (§10.1) | the project ID for a project's log state, the user ID for state across projects |
| `draft-store` | a client's local draft, under the draft-store key (§10.2) | the ID of what the draft is for (a project's manifest draft: the project ID) |
| `index-cache` | the AAD of a client's cached project index, which uses AES-GCM under the device key (§10.3) | the project ID |
| `annotation-draft` | a client's local draft of an annotation, under the annotation's object key (§10.4) | the annotation ID |
| `labelmap-draft` | a client's local draft of a labelmap mask, under the object key of the mask asset it will be uploaded as (§10.5) | that asset ID |
| `review-draft` | a reviewer's local draft of a verdict on an annotation (its reason, and a verdict waiting to be sent), under that annotation's object key (§10.6) | the reviewed annotation's ID |
| `session-message` | a message of an interactive session (1.5, §4.4), under the job's session key | the job ID |
| `annotation-log` | a batch of a member's process log (1.9), under the key derived for the batch's ID | the batch ID |

Later versions add types to this table; a type string MUST NOT be reused for another meaning. Since version 1.1 the types `entity-meta`, `annotation-payload`, `job-log`, `manifest-text`, `audit-reason`, `project-secret` and `project-text` are **context-bound** and use version 2 (§4.1), as do the export types `export-parameters` and `export-link` and the 1.2 types `bound-job-parameters` and `bound-export-parameters`, the 1.5 type `session-message` and the 1.9 type `annotation-log`; the others stay at version 1.

### 4.1 Context-bound small objects, version 2 (1.1)

Version 1 binds a small object to its type, ID and revision only. The server keeps the hierarchy (which study a series belongs to, which target an annotation is about) in plaintext, so it could move a version 1 object under another parent or target, and replay an older one of the same row. Version 2 binds the object to that context too:

```
smallObject₂ = u8(2) ‖ nonce ‖ AEAD.encrypt(K, nonce, A₂, plaintext)
A₂ = "YGG1" ‖ u8(2) ‖ u8(len(type)) ‖ type ‖ objectId ‖ u32be(revision) ‖ H(context)
```

- `nonce` is 24 random bytes, as in version 1; a reader MUST reject an input shorter than 41 bytes (`malformed`).
- `type` is one of the context-bound types below. A reader of a context-bound type MUST reject version 1 and any version other than 2 (`malformed`); a version 1 reader rejects version 2 the same way.
- `context` is the type's canonical encoding below, and `H(context)` its SHA-256. An encoder MUST reject a context that breaks its rules (`invalid-argument`).
- `revision` is the row's metadata revision for `entity-meta`, the annotation revision for `annotation-payload`, and 0 for the other types.
- The type is in the AAD, so an object of one type never opens as another, even under the same context encoding (`job-log` and `bound-job-parameters`, or `export-parameters` and `bound-export-parameters`).

| `type` | `context` |
| --- | --- |
| `entity-meta` | `projectId ‖ u8(len(kind)) ‖ kind ‖ parentId`. `kind` is `patient`, `study`, `series`, `asset` or `folder` (ASCII); `parentId` is the patient's ID for a study, the study's for a series, the series' for an asset (for an attachment filed under a study or a patient, specs 1.8.0: that study's or patient's; for an example image of a label guideline, which belongs to the project, specs 1.20.0: the project's ID), and empty for a patient and a folder. |
| `annotation-payload` | `projectId ‖ u8(len(targetKind)) ‖ targetKind ‖ targetId ‖ u8(len(task)) ‖ task`. `targetKind` is `patient`, `study`, `series`, `asset` or `annotation` (a region's parent annotation); `task` is the revision's task ref `<task id>@<manifest version>` (specs/README.md) in ASCII, the version from 1 to 2³²−1. |
| `job-log` | `projectId ‖ jobId`: the job the line or failure details belong to; for an export's failure details or archive location, the export ID. |
| `bound-job-parameters` (1.2) | `projectId ‖ jobId`: the job the parameters are for (§4.2). |
| `bound-export-parameters` (1.2) | `projectId ‖ exportId ‖ u8(len(destination)) ‖ destination`: the export the parameters are for and where its archive goes, `host` or `worker` in ASCII (`specs/export/api-v1.md` §3), 1 to 32 bytes of `[a-z0-9-]` (§4.3). |
| `manifest-text`, `audit-reason`, `project-secret`, `project-text`, `export-parameters`, `export-link` | `projectId`. |
| `session-message` (1.5) | `projectId ‖ jobId ‖ u8(len(sender)) ‖ sender ‖ u32be(seq)`: the session's job, who sent the message, `member` or `processor` in ASCII, and its place in that sender's messages, from 0 (§4.4). |
| `annotation-log` (1.9) | `projectId ‖ sessionId ‖ u32be(seq)`: the annotation session the batch was recorded in and its place among the session's batches, 0 for the first and one more for each later one (at most 2³²−1; an encoder MUST reject another value, `invalid-argument`). Every member of the project can derive the key, as for annotations; the server learns how many batches a session has and their sizes, which it stores, and nothing of their content. |

IDs are 16 bytes each and labels carry their length, so every context is unambiguous.

**Revisions of entity metadata.** The `revision` of an `entity-meta` object is a per-row counter: 0 when the row's metadata is first written, and one more on every later write of that row's `enc_meta`. The server stores it in plaintext next to the ciphertext and requires each write to carry the next value. A reader keeps the highest revision it has verified for each row and MUST reject (`rejected`) an object of a lower revision: an older `enc_meta` replayed by the server. A reader that has never seen the row accepts any revision; that first contact is the limit of the check. The kept revision only ever rises: nothing the server says lowers or clears it, neither the row's deletion (the same ID may be listed again) nor a request to sync again from scratch, so a reader that forgets the row's other state keeps its revision for as long as it keeps anything of the project.

**What the binding gives.** A server that moves a row to another parent, an annotation to another target or task, or an object into another project, or that relabels its revision, makes it fail authentication; one that serves an older revision of a row the reader has seen is detected by the revision check, for as long as the reader keeps the revision it saw. A reader SHOULD keep, per object, the highest revision it opened and reject a lower one (`rejected`); what it keeps, and for how long, is its own (1.3 note, review finding R1-L9): the reference web app keeps entity metadata's per device with its index (on a trusted device) and annotation payloads' for as long as the keys are unlocked, and processors and export workers keep none. A reader without a kept revision accepts any revision on first sight. A reader checks the context it rebuilds from the row's plaintext, so the plaintext hierarchy is then as authentic as the ciphertext.

### 4.2 Job parameters (1.1, 1.2)

A processor job's parameters are a small object whose key `K` is granted to the processor (§6.1).

- **Type and context (1.2).** Since version 1.2 they are a context-bound object of type `bound-job-parameters` (§4.1) with context `projectId ‖ jobId`. The triggering member's client chooses the job's ID (a UUIDv7, §7) before it seals the parameters and sends it with the job (`specs/processor/api-v1.md` §2). A server that attaches one job's parameters to another job, of the same processor and epoch, makes them fail authentication for the processor and for every member (review finding G2-L3). Before 1.2 they were a version 1 object of type `job-parameters`, bound to their own ID only.
- **Readers (1.2).** A processor MUST open a job's parameters as `bound-job-parameters` with the job ID of its lease and MUST refuse the job when they do not open (a version 1 object is `malformed`), so a job queued before 1.2 with parameters is refused and runs again when it is triggered again. A member's client opens `bound-job-parameters` with the job's ID; it MAY open `job-parameters` to show the parameters of a job created before 1.2, and SHOULD then say that they are not bound to the job.
- **Who asked (1.3).** Binding does not authenticate: the parameters' key reaches the processor through HPKE base mode, which anyone can seal to its public key, so a server can seal parameters of its own for the real job ID under a key of its own (review finding R1-M3). Since 1.3 the triggering member signs a job statement (§6.3) that names the parameters' ID, epoch and the hash of their small object, and a processor MUST verify it before it opens them.
- **Key (1.1).** A member's client derives `K` like every member-written object key (§2.1), from the epoch secret of the payload's epoch and the payload's ID, rather than drawing it at random, so every member of the project can open a job's parameters. Parameters written before 1.1 under a random key cannot be opened by members.
- **Parameters hash (1.1).** The plaintext `parametersHash` a processor states with each result (`specs/processor/api-v1.md` §2) is

  ```
  parametersHash = hex(HMAC-SHA256(K, "YGG1 parameters-hash" ‖ plaintext))
  ```

  over the exact plaintext bytes, in lowercase hex; a job without parameters states the SHA-256 of the empty string. Version 1 stated the plain SHA-256 of the plaintext, which the server stores in plaintext: anyone holding it could try every likely parameter set (review finding L20). A member's reader computes the HMAC from the opened parameters and MUST NOT accept a result's hash that differs from it, a plain SHA-256 included. An implementation MUST reject a key that is not 32 bytes (`invalid-argument`). The hash is the same for both types.
- **Note on the HMAC key (G2-I1).** The HMAC reuses the AEAD key `K`. No interaction between XChaCha20-Poly1305 and HMAC-SHA256 under one key is known, and the domain string keeps the HMAC's inputs apart, so 1.2 keeps it. The next format version that changes the parameters SHOULD use `K_h = HKDF(ikm = K, salt = empty, info = "YGG1 parameters-hash")` instead.

### 4.3 Export parameters (1.2)

An export's parameters (`specs/export/parameters-v1.schema.json`) are sealed by the admin's client under a key derived from the epoch secret and the payload's ID (§2.1), and that key is granted to the export worker with `export-key-grant` (§6.1).

- **Type and context.** Since version 1.2 they are a context-bound object of type `bound-export-parameters` (§4.1) with context `projectId ‖ exportId ‖ u8(len(destination)) ‖ destination`. The admin's client chooses the export's ID (a UUIDv7, §7) and its destination before it seals them, and sends both with the export (`specs/export/api-v1.md` §3).
- **What binding prevents (G2-H2).** The server names the export, its destination and its parameters in the worker's lease. Bound parameters fail authentication when the server serves the admin's parameters for another export, or for this export with another destination, and an earlier export cannot be re-run under a new ID.
- **What binding does not prevent (1.3, R1-H1).** The parameters' key reaches the worker through `export-key-grant`, HPKE base mode, which anyone can seal to the worker's public key. A server can therefore seal parameters of its own, for the real export ID and the destination `host`, under a key of its own, grant that key, and requeue the export: the worker opens them and every real grant (bound to the export ID, not to the destination), and uploads the archive to the host. Version 1.2 claimed the destination was protected; it was not. Since 1.3 the admin signs an export statement (§6.3) naming the destination and the exact parameters, and the worker refuses an export whose statement does not verify.
- **Readers.** An export worker MUST verify the export's statement (§6.3) against its replayed log and the lease, then open the parameters as `bound-export-parameters` with the export ID and destination of its lease, and MUST refuse the export when either fails. It MUST refuse `export-parameters` (the 1.1 type, bound to the project only): an export queued before 1.2 fails and is created again, and so does one created before 1.3, which has no statement. An admin's client that shows an export's parameters opens them with the export's ID and destination.
- `export-parameters` remains defined so that 1.1 objects can be read.

### 4.4 Interactive sessions (1.5)

An interactive session (`specs/processor/api-v1.md` §6) is a processor job its member keeps open while they work: they send prompts (points on a slice, for example), and the processor answers each with a result (a mask) while they wait. The server relays the messages and cannot read them.

- **The session key.** A session is a job with parameters (§4.2) and a statement (§6.3), like any other. Its messages are under the **session key**

  ```
  K_s = HKDF-SHA256(ikm = K, salt = empty, info = "YGG1 session-key" ‖ jobId)
  ```

  where `K` is the key of the job's `bound-job-parameters` object, the one its statement names. A member's client derives `K` from the epoch secret (§4.2), and the processor opens it from its grant (`bound-object-key-grant`, §6.1), after it verified the statement that names the parameters; nobody else holds it, the server included. An implementation MUST reject a `K` that is not 32 bytes (`invalid-argument`). The derivation keeps the parameters' key to the parameters, as G2-I1 recommends for new uses of a key.
- **Messages.** Each message is a context-bound small object (§4.1) of type `session-message` under `K_s`, whose object ID is the job's ID, revision 0, and whose context is `projectId ‖ jobId ‖ u8(len(sender)) ‖ sender ‖ u32be(seq)`: `sender` is `member` for what the member's client sends and `processor` for what the processor sends, and `seq` is the message's place among that sender's messages in the session, 0 for the first and one more for each later one (at most 2³²−1). An encoder MUST reject another sender or a `seq` out of range (`invalid-argument`).
- **Reading.** A reader opens the n-th message it receives from the other side with `seq` n − 1, and MUST end the session when one fails (`authentication-failed`): a message the server dropped, repeated, reordered, took from another job or sent back to its sender does not open, so the messages a reader accepts are exactly the other side's, in their order, with none missing before the last.
- **What it does not give.** Every member of the project can derive `K_s` (as they can open the job's parameters), so the server, helped by another member, could insert messages into a member's session; a processor's results are not signed (§6.2), so the member's client treats them as proposals only, which the member keeps, edits or discards and which become the member's own work once kept. The server learns how many messages flow each way, their sizes and their timing. A session's messages are not stored: the server relays them and keeps none.

## 5. Errors and versioning

- Every failure is fatal. An implementation MUST NOT release any plaintext from a container or small object that fails a check, except chunks that were verified individually during a range read (§3.3).
- Implementations report failures with these codes, which the test vectors use:

  | Code | Meaning |
  | --- | --- |
  | `invalid-argument` | The caller passed a bad value: wrong key length, malformed or non-v7 ID, epoch or revision out of range, plaintext not matching the declared length |
  | `malformed` | The input violates the format: bad magic, version, key mode, epoch, chunk size or length field; wrong container, chunk or sealed-key length; chunk index out of range; unknown small-object version |
  | `authentication-failed` | An AEAD tag, HPKE open or signature failed: wrong key, wrong ID, type, revision, context, epoch, purpose or root, tampered bytes, an output signed by another key or over other values, or a key that does not match its published public key |
  | `rejected` | The input is well-formed and authentic but breaks a rule: of the signed log (§14), such as a signer who is not an admin, a fork, gap or replay, a changed root, an epoch or manifest version out of sequence, an epoch key that does not match its epoch record, or a log that does not match a trust anchor; a key mode its writer does not use (§2.3); a revision older than one already seen (§4.1); or an output whose processor the log does not register (§6.2) |

- Checks run in the order given in §3.4, so `malformed` takes precedence over `authentication-failed`. In the signed log (§14), a record is decoded (`malformed`), placed (`rejected`), then its signature is verified (`authentication-failed`), then its rules are applied (`rejected`).
- **Versioning.** The container and small objects carry a version byte. A change to their layout or primitives gets a new version, and readers reject versions they do not know. HPKE wire formats carry no version: a new layout uses new `purpose` strings.

## 6. HPKE

Key sealing uses RFC 9180 with:

- **Suite:** DHKEM(X25519, HKDF-SHA256) (`kem_id` 0x0020), HKDF-SHA256 (`kdf_id` 0x0001), ChaCha20-Poly1305 (`aead_id` 0x0003);
- **Mode:** base (`mode_base`), single-shot `Seal`/`Open` (sequence number 0);
- **AAD:** empty. Context is bound through `info`, because pyca's HPKE has no `aad` parameter.
- **Wire format:** `enc ‖ ct`, where `enc` is the 32-byte ephemeral public key. A sealed 32-byte key is therefore 32 + 32 + 16 = 80 bytes; a reader MUST reject other lengths and any opened key that is not 32 bytes.

### 6.1 `info`

```
info = "YGG1" ‖ u8(len(purpose)) ‖ purpose ‖ subjectId ‖ u32be(epoch) ‖ H(pkR)
```

- `purpose`: 1 to 32 bytes of `[a-z0-9-]`, from the table below;
- `subjectId`: the 16-byte ID of what the sealed key belongs to;
- `epoch`: the epoch the sealed key belongs to;
- `H(pkR)`: SHA-256 of the recipient's raw 32-byte X25519 public key, its **key ID**. The opener computes it from its own key pair.

`info` is 4 + 1 + `len(purpose)` + 16 + 4 + 32 = 58 to 89 bytes, within the 128-byte limit of `@hpke/core` (1.3 corrects the count, which earlier versions gave as 57 to 89; R1-I7). New purposes MUST stay within 32 bytes, and a purpose whose `info` grows past the root (`export-key-grant`) within 128 bytes in all.

| `purpose` | Plaintext | Recipient | Subject | Epoch |
| --- | --- | --- | --- | --- |
| `object-key` | an object key in mode `sealed` (§2.2) | epoch public key `pk_e` | the object ID | `e` |
| `object-key-grant` | an object key granted for one processor job: an input's key re-sealed (per-job access, spec §10), or the key of the job's parameters | the processor's X25519 key | the object ID | the object's epoch |
| `epoch-key` | an epoch private key `sk_e` (§12.3) | a member's identity X25519 key, or a full-project processor's X25519 key | the project ID | `e` |
| `epoch-chain` | the epoch private key `sk_e` (§12.4) | the next epoch's public key `pk_{e+1}` | the project ID | `e` |
| `bound-object-key-grant` (1.1) | as `object-key-grant`, bound to the project's log root | the processor's X25519 key | the object ID | the object's epoch |
| `bound-epoch-key` (1.1) | an epoch private key `sk_e` for a full-project processor, or (1.10) for the server of an open project, bound to the project's log root | the processor's X25519 key, or the escrow key of the log's `escrow` record | the project ID | `e` |
| `device-approval` (1.4) | a key bundle's bundle key `BK`, handed to a new device of the account (§11.6) | the new device's ephemeral X25519 key | the approval request ID | 1 |
| `export-key-grant` (1.2) | an object key granted for one export: an input's key, or the key of the export's parameters (§4.3); bound to the project's log root and the export ID | the export worker's X25519 key | the object ID | the object's epoch |

**Bound purposes (1.1).** For the two bound purposes, `info` ends with the project's log root (§14.1, 32 bytes):

```
info = "YGG1" ‖ u8(len(purpose)) ‖ purpose ‖ subjectId ‖ u32be(epoch) ‖ H(pkR) ‖ root
```

`info` is then at most 4 + 1 + 32 + 16 + 4 + 32 + 32 = 121 bytes, still within 128. An implementation MUST reject a bound purpose without a 32-byte root and a root with any other purpose (`invalid-argument`). Since version 1.1, a member's client grants keys and job parameters to processors only with `bound-object-key-grant` (an export's keys since 1.2 only with `export-key-grant`, below), and wraps epoch keys to full-project processors only with `bound-epoch-key`; a processor opens only those, under the root of the log it replayed against its trust anchor (§14.2). A grant made for the real project therefore does not open for a processor that was shown a forged log, whatever that log says. Wraps to members keep `epoch-key`: members check the root through their pins and safety codes (§14.2, §15). `object-key-grant` remains defined so that version 1 grants can be read.

**Export grants (1.2).** For `export-key-grant`, `info` ends with the root and then the export's ID (16 bytes):

```
info = "YGG1" ‖ u8(len(purpose)) ‖ purpose ‖ subjectId ‖ u32be(epoch) ‖ H(pkR) ‖ root ‖ exportId
```

`info` is then 4 + 1 + 16 + 16 + 4 + 32 + 32 + 16 = 121 bytes. An implementation MUST reject `export-key-grant` without a 32-byte root or without an export ID, and an export ID with any other purpose (`invalid-argument`). Since version 1.2 an admin's client grants an export's keys (its inputs' and its parameters') only with `export-key-grant`, for the export ID it chose (§4.3); an export worker opens only that purpose, with the export ID of its lease and the root it replayed, and MUST refuse a grant of `bound-object-key-grant`. A grant made for one export therefore does not open in another export, even of the same worker: the server can neither add an earlier export's objects to a new one (G2-H2) nor feed a job's grants to an export worker. Job grants keep `bound-object-key-grant`.

A grant does not bind the destination, and in HPKE base mode anyone can seal one: a grant says which export or job a key is for, never who granted it (R1-H1, R1-M3). The signed statements of §6.3 say that.

### 6.2 Processor output signatures (1.1, 1.3)

A sealed key (§2.2) proves nothing about its writer, so a processor signs every object it writes (derived assets, annotation payloads, job log lines and failure details; an export worker's failure details and archive location; since 1.8 a derived series' metadata and its assets' metadata) with the Ed25519 key of its `processor` record (§13.3). Since version 1.3 it signs version 2 of the message, which binds the statement of the job or export it works for (§6.3):

```
message₂ = "YGG1-OUT" ‖ u8(2) ‖ root ‖ processorId ‖ statementHash ‖ u8(len(type)) ‖ type ‖ objectId ‖ u32be(revision) ‖ u32be(epoch) ‖ sealedKey ‖ H(content)
message₁ = "YGG1-OUT" ‖ u8(1) ‖ root ‖ processorId ‖ u8(len(type)) ‖ type ‖ objectId ‖ u32be(revision) ‖ u32be(epoch) ‖ sealedKey ‖ H(content)
σ        = SIG.sign(processor's Ed25519 key, message)
```

- `root`: the project's log root (§14.1), as the processor replayed it against its anchor (§14.2);
- `processorId`: the processor's registration ID (the `processorId` of its record);
- `statementHash` (version 2): `H(statement)`, the SHA-256 of the exact bytes of the job or export statement (§6.3) the processor verified for the job or export the object belongs to;
- `type`: `asset`, `annotation-payload`, `job-log` or, since 1.8, `entity-meta` (ASCII);
- `objectId`, `revision` (the annotation revision for `annotation-payload`, the metadata revision for `entity-meta`, which for a derived series and its assets is always 0; 0 otherwise) and `epoch` (the epoch the key is sealed to);
- `sealedKey`: the 80-byte HPKE-sealed object key (§2.2);
- `content`: for an asset, its 37-byte container header (§3.1), whose hash every chunk's AAD binds under the sealed key; for a small object, the whole sealed small object.

Version 1 is what processors signed from 1.1 to 1.2; since 1.3 a processor signs version 2 for everything it writes for a job or export whose statement it verified, and version 1 only for the failure details of one it refused before its statement verified (they bind no statement, which is all they then claim). An output's row states the statement hash in plaintext (spec §4; the reference server copies it from the job); log lines and failure details take it from their job or export.

A reader MUST verify `σ` before it trusts the object: it rebuilds the message from the row (version 2 with the row's statement hash when the row states one, version 1 otherwise; for log lines and failure details, version 2 with their job's or export's statement hash, then version 1) with the root of its own replayed log, looks the processor up in the replayed log (`rejected` if the log never registered it), and verifies `σ` under that processor's `ed25519` key (`authentication-failed`). An object without a signature is not authentic. A server that removes or changes a row's statement hash breaks the signature, so the hash a version 2 signature verifies with is the one the processor signed. A reader that shows what a job or export was asked to do (its parameters, targets, destination) SHOULD verify the statement whose hash the output binds (§6.3), and compare it with what it shows.

**Removed processors (1.3, R1-L2).** Replay records, for a processor it removes, the epoch current at the removal (`removedEpoch`, §14.1). A reader MUST reject (`rejected`) an output of a removed processor whose `epoch` is greater than its `removedEpoch`: the removal of a full-project processor rotates (§12.5), so whoever keeps the removed processor's signing key, usually the reason it was removed, cannot add outputs that verify under a later epoch. Its earlier outputs keep verifying, and a reader SHOULD show them as written by a removed processor. What the rule does not reject (clarified in contracts release 1.4.0, G2 review round 2, finding R2-L1): an output sealed to an epoch up to and including `removedEpoch`. Every epoch's public key stays public, so whoever keeps the removed processor's signing key can seal a key to the removal epoch (or an earlier one) and sign an output that verifies indefinitely, after any number of rotations, for a processor of either access: a full-project processor's removal rotates, but its removal epoch is still one it may sign for. Such an output cannot be told apart from one the processor wrote while it was registered; only the "removed processor" mark distinguishes either from the outputs of current processors, so a reader SHOULD show every output of a removed processor with that mark, whatever its epoch.

Because the message binds the sealed key and the content, a server that opens a key the processor sealed to a forged `pk_e` and re-seals it to the real one breaks the signature, and so does one that substitutes its own key, object, revision, epoch or ciphertext. HPKE's authenticated mode (`mode_auth`) would also authenticate the sender, but pyca `cryptography` (50) offers only the base mode, and the processors' Ed25519 keys are already in the signed log.

What the signature does not bind (note, 1.2; review finding G2-I3): a derived asset's target and series. They are plaintext columns, and a derived asset carries no context-bound metadata (§4.1), so a server can list a validly signed derived asset under another target or series. A reader MUST therefore reach a derived asset only through a verified payload that names it: an `annotation-payload` the processor signed, bound to its target and task (§4.1), whose asset IDs the reader then opens. It MUST NOT treat an asset as a result of a job, or of a target, because the server lists it under that job, target or series. Since 1.3 a version 2 signature binds the statement, and so the job, the object was written for.

**Derived series (1.8).** A derived series and its assets are not derived assets. The series' metadata is an `entity-meta` object bound to its study (§4.1), signed as `entity-meta`; each asset's container is signed as `asset` and its metadata, bound to the series and under the same sealed key, as `entity-meta`. A reader MUST verify the series' signature before it opens its metadata, and both of an asset's before it uses the asset, and MUST treat a `sealed` series or asset as a processor's only once they verify (§2.3). The series' metadata names its source series, processor and job (`data/entity-meta-v1` `derivedFrom`); a reader MUST compare them with what the row states and with the signer, and refuse a member's series that names them.

### 6.3 Signed statements (1.3)

Grants and bound objects (§4.2, §4.3, §6.1) say which export or job a key or an object belongs to, never who asked for it: anyone can seal a key to a worker's or processor's public key. So the member who creates an export or triggers a job signs a **statement** of what they ask, with their identity's Ed25519 key (§10), and the export worker or processor verifies it against the log it replayed (§14.2) before it opens any key of the export or job. A request the server made up, or changed, is refused (review findings R1-H1, R1-M3).

```
exportStatement = "YGG1-EXPORT" ‖ u8(1) ‖ root ‖ exportId ‖ signer ‖ workerId ‖ u8(len(destination)) ‖ destination ‖ u8(days)
                  ‖ parametersId ‖ u32be(parametersEpoch) ‖ H(parameters)
jobStatement    = "YGG1-JOB" ‖ u8(1) ‖ root ‖ jobId ‖ signer ‖ processorId ‖ u16be(n) ‖ target_1 ‖ … ‖ target_n ‖ jobParameters ‖ jobGrants
target          = u8(len(kind)) ‖ kind ‖ targetId
jobParameters   = u8(0)                                                    (no parameters)
                | u8(1) ‖ parametersId ‖ u32be(parametersEpoch) ‖ H(parameters)
jobGrants       = u8(0)                                                    (full-project access: no grants)
                | u8(1) ‖ u32be(m) ‖ H(grant_1 ‖ … ‖ grant_m)
grant           = objectId ‖ u32be(epoch) ‖ grantedKey
σ               = SIG.sign(signer's identity Ed25519 key, statement)
```

- `root`: the project's log root (§14.1), as the signer's client replayed it; it binds the project.
- `exportId`, `jobId`: the IDs the client chose (§7).
- `signer`: the signing member's user ID.
- `workerId`, `processorId`: the registration ID of the export worker or processor (the `processorId` of its record, §13.3).
- `destination`: where the archive goes, `host` or `worker` (`specs/export/api-v1.md` §3), 1 to 32 bytes of `[a-z0-9-]` as in §4.1.
- `days`: how long the archive is kept once ready, 1 to 255 (the reference server allows 1 to 30).
- `parametersId`, `parametersEpoch`, `H(parameters)`: the `id` and `epoch` of the parameters' `GrantedPayload` and the SHA-256 of its exact small object (the `ciphertext` bytes). The parameters' key is not listed: only the right key opens that small object.
- targets: the job's targets (`common/v1` `Target`), `kind` one of `patient`, `study`, `series`, `asset` and `annotation` in ASCII; 1 to 65535 of them, ordered by `targetId` bytes, ascending, with distinct IDs.
- grants: for per-job access, every key the job grants besides the parameters' (`processor/api/job-create-request-v1` `grants`): the object ID, the epoch and the 80-byte sealed key, ordered by object ID bytes, ascending, with distinct IDs; `m` is 0 to 2³²−1. A job of a full-project processor grants nothing and writes `u8(0)`.

An encoder MUST reject anything else (`invalid-argument`). A decoder MUST reject as `malformed` a wrong domain string or version, a field out of range, targets out of order or repeated, an unknown target kind, a flag other than 0 or 1, and missing or trailing bytes, so the encoding is canonical. An export statement is 146 + `len(destination)` bytes. The domain strings `"YGG1-EXPORT"` and `"YGG1-JOB"` differ from each other and from `"YGG1-REC"`, `"YGG1-BUNDLE"` and `"YGG1-OUT"` at their sixth byte, so no message signed for one use is one of another (§10).

**Verifying.** An export worker or processor verifies the statement of each export or job it claims, against the log state it replayed against its anchor (§14.2), before it opens any key of the export or job:

1. Decode the statement (`malformed`).
2. Compare it with the lease, `rejected` on any difference: the root is the replayed root; the export or job ID is the lease's; the worker or processor ID is its own registration's. For an export: the destination, the days, and the parameters' ID, epoch and the SHA-256 of their `ciphertext` are the lease's. For a job: the targets are the lease's (as a set); the parameters are absent exactly when the lease has none, and otherwise match as for an export; a per-job processor computes `m` and the digest from the lease's inputs (each object with a granted key, ordered as above) and compares both; a full-project processor requires `u8(0)` and opens no granted key. Because a full-project statement covers no grants, a full-project processor MUST refuse (`rejected`) any input the lease gives with a granted key instead of a key under the epoch, whatever its kind (an asset, an annotation, an entity), before it opens it: anyone can seal a key to its public key, so such an input could be the server's (clarified in contracts release 1.4.0, G2 review round 2, finding R2-M1). Likewise a per-job processor opens only granted keys, which the statement covers.
3. Check the signer in the replayed log: for an export, a member whose role is `admin`; for a job, a member of any role, or (1.14) the project ID itself in a log with an escrow signer (§13.3, 1.11) (`rejected` otherwise). Verify `σ` under the signer's current `ed25519` key, or for the project ID under the escrow signer's key (`authentication-failed`).

A statement whose signer the log has since removed, demoted (an export's) or given new keys no longer verifies: the export or job is created again by someone the log trusts now. **In an open project** (1.15) work that waits need not be: an export statement also verifies under each key of the signer in `formerAdmins` (§14.1) whose `untilEpoch` is at least the epoch of the statement's parameters, and the server MAY sign the statement of a queued job again itself, with the project ID as its signer (1.14). A server that takes a new statement MUST accept only the signer's current key. The server stores the statement and its signature with the export or job (spec §4) and sends them in the lease (`specs/export/api-v1.md` §3, `specs/processor/api-v1.md` §2). An admin's or member's client that shows an export or a job MAY verify its statement the same way.

What a statement does not cover. An export's inputs (up to millions of objects, granted in batches after the statement is signed) are not listed: a server can still leave objects out of an export, or add objects of its own making under keys of its own, which never reveals an object it was not granted (threat model, limit 19). A job's inputs are covered for per-job access through the grants; with full-project access, the processor reads what the server lists under the targets, only under keys of the epoch (never a grant, step 2), checked by key mode and writer (§2.3) and with member-written metadata bound to its parent (§4.1). A server can withhold or delay any export or job, and requeue one, which runs it again under the same statement.

**Processors' outputs under a grant** (contracts release 1.27.0; a reader rule, no layout change). A per-job processor and an export worker receive another processor's output (a derived asset, a processor's `annotation-payload`) under a key a member granted, which replaces the sealed key the writer signed (§6.2), so the signature alone cannot be checked against the lease's key. The lease therefore repeats the writer's `sealedKey` beside its signature (`writtenBy`), and the reader MUST: verify `σ` over that sealed key and the content (the asset's header, the payload's exact bytes) against a processor of its replayed log, then open that same content with the granted key. Only the key the processor sealed authenticates what it wrote (every chunk's AAD binds the signed header; the payload's AEAD tag covers the signed bytes), so a grant of any other key fails to open it, and a server or member cannot pass an object of their own making off as the processor's. A reader MUST refuse such an input without the signature or the sealed key. Whether an input is a processor's is read from the content where it can be (an asset's header key mode, which the chunks authenticate) and otherwise from the envelope's actor; a relabelled member's annotation then lacks a valid processor signature, and a relabelled processor's lacks a member's (§6.5), so either way it is refused.

### 6.4 Signed snapshot statements (1.6)

A **snapshot** is a frozen dataset release: the exact objects of a project and the revision of each annotation it holds, so that the release can be exported again, identically, after the annotations changed. The server keeps the list as plaintext metadata (object IDs and revisions; spec §4). So that a server cannot add, drop or swap an object or a revision, the admin who makes the snapshot signs a statement of it with their identity's Ed25519 key (§10):

```
snapshotStatement = "YGG1-SNAPSHOT" ‖ u8(1) ‖ root ‖ snapshotId ‖ signer ‖ u32be(manifestVersion) ‖ u8(consensus)
                    ‖ u32be(n) ‖ H(entry_1 ‖ … ‖ entry_n) ‖ H(notes)
entry           = u8(len(kind)) ‖ kind ‖ objectId ‖ u32be(revision)
σ               = SIG.sign(signer's identity Ed25519 key, snapshotStatement)
```

- `root`: the project's log root (§14.1) as the signer's client replayed it; `snapshotId`: the ID the client chose (§7); `signer`: the signing admin's user ID.
- `manifestVersion`: the manifest version the snapshot was made under, 1 to 2³²−1.
- `consensus`: `1` when a recorded consensus replaced, on its task and target, the readers' annotations it combines (spec §14: "applying the consensus rules"), `0` when the snapshot keeps every reader's annotation.
- entries: every object the snapshot holds, `kind` one of `patient`, `study`, `series`, `asset` and `annotation` in ASCII, `revision` the annotation's revision (from 1) and 0 for any other kind; 1 to 2³²−1 of them, ordered by `objectId` bytes, ascending, with distinct IDs. `n` is their count.
- `H(notes)`: the SHA-256 of the exact sealed small object holding the snapshot's name and notes (a `project-text` object whose ID is the snapshot's, §4).

A snapshot statement is 151 bytes. An encoder MUST reject anything else (`invalid-argument`), and a decoder MUST reject as `malformed` a wrong domain string or version, a manifest version or count of 0, a flag other than 0 or 1, and missing or trailing bytes. The domain string differs from `"YGG1-REC"`, `"YGG1-BUNDLE"`, `"YGG1-OUT"`, `"YGG1-EXPORT"` and `"YGG1-JOB"` at its sixth byte.

**Verifying.** A reader (the server when the snapshot is sealed, an admin's client before it shows, compares or exports one) lists the snapshot's entries, computes `n` and the digest from them, decodes the statement (`malformed`), compares the root with its replayed root and the snapshot ID, manifest version, consensus flag, count, digest and notes hash with what it holds (`rejected` on any difference), collects the signer's admin keys: their current `ed25519` key if the replayed log lists them with the role `admin`, and (1.15) each of their keys in `formerAdmins` (§14.1) whose `untilManifest` is at least the statement's manifest version. With none it MUST reject (`rejected`); otherwise `σ` MUST verify under one of them (`authentication-failed`). The server, when the snapshot is sealed, MUST accept only a current admin's current key.

What it does not cover. A statement says under which manifest version it was signed, not when: since 1.15 a former admin, or whoever holds a key an admin replaced, can still sign a statement for a manifest version published before they stopped being one, and a server that helps them can present it as made then (as for retired keys, §6.5). It gains them nothing they could not have signed at the time. The statement binds identities and revisions, not contents: an annotation's revision is its own context-bound, authenticated object (§4.1), so the pair names exactly one payload. A server can still withhold an object a snapshot names (an export then lacks it, and the client says so) or delete it (spec: deleting a patient's data removes it from every snapshot).

### 6.5 Annotation signatures (1.7)

Every member holds the epoch keys, so an `annotation-payload` sealed under a derived key (§2.1) says nothing about which member wrote it, and the revision's writer (the annotation's author, the admin who migrated it, the reviewer who revised a consensus) is a plaintext column the server could change. Since 1.7 the member who writes a revision signs it with their identity's Ed25519 key (§10):

```
annotationMessage = "YGG1-ANNOT" ‖ u8(1) ‖ root ‖ signer ‖ author ‖ annotationId ‖ u32be(revision) ‖ u32be(epoch) ‖ H(context)
                    ‖ u8(len(consensus)) ‖ consensus ‖ u16be(m) ‖ derivedFrom_1 ‖ … ‖ derivedFrom_m ‖ H(payload)
σ                 = SIG.sign(signer's identity Ed25519 key, annotationMessage)
```

- `root`: the project's log root (§14.1) as the signer's client replayed it; `signer`: the signing member's user ID.
- `author`: the annotation's author, the member whose opinion it is (for a consensus, the reviewer who created it). It is the signer for every revision its author writes; a revision an admin migrated on a manifest edit (architecture §32) names the admin as signer and keeps the author, so a server can neither present a migrated revision as the admin's own annotation nor an admin's annotation as a migration of someone else's.
- `annotationId`, `revision` (from 1) and `epoch`: the annotation, the revision written, and the epoch the payload's derived key belongs to (from 1).
- `context`: the payload's `annotation-payload` context (§4.1: the project, target kind and ID, and the revision's task ref), whose SHA-256 the payload's AAD binds too.
- `consensus`: for a consensus (spec §6), its rule, 1 to 32 bytes of `[a-z0-9-]` (`majority-vote`, `median`, `mean`, `staple`, `adjudicator`); empty (`u8(0)`) for a reader's annotation.
- `derivedFrom`: the IDs of the annotations the revision names as derived from (an edited proposal, a consensus's inputs), ordered by ID bytes, ascending, with distinct IDs; `m` is 0 to 65535.
- `payload`: the exact sealed small object (§4.1), so the body, its selector and every derived asset the body names are covered.

An encoder MUST reject anything else (`invalid-argument`). The domain string differs from `"YGG1-REC"`, `"YGG1-BUNDLE"`, `"YGG1-OUT"`, `"YGG1-EXPORT"`, `"YGG1-JOB"` and `"YGG1-SNAPSHOT"` at its sixth byte. The message is not stored: a reader rebuilds it from the row (the server stores `σ` and the signer's user ID with the revision, spec §4).

**Verifying.** A reader rebuilds the message with the root of its own replayed log and collects the signer's keys: their current `ed25519` key if the log lists them as a member, and each key the log retired for them (§14.1) whose `untilEpoch` is at least the message's `epoch`. With no key it MUST reject (`rejected`); otherwise `σ` MUST verify under one of them (`authentication-failed`). The reader rebuilds `author` from the row (the annotation's author), so a relabelled author fails the signature. It then MUST compare the signer with who the revision says wrote it, and treat a mismatch as not verified: for a reader's annotation, the author, or for a revision a manifest edit migrated, the admin the row names, whose key that verified MUST be an admin's: of an admin of the replayed log now, or (1.15) one in `formerAdmins` (§14.1) with `untilEpoch` at least the message's `epoch` and `untilManifest` at least the manifest version of the task ref; a consensus may be revised by any reviewer, so for one the reader shows the signer. A member revision without a signature is not verified (it was written before 1.7, or the server removed the signature): a reader SHOULD show it and its content with that mark rather than hide it, and MUST NOT treat it as its author's, for example when accepting it in review or exporting it.

**Retired keys.** A member who starts over gets new keys (`member-key` without an invitation), and one who is removed keeps no key in the log; their earlier annotations would stop verifying under a current-key rule. Replay therefore keeps the key each such record retired, with `untilEpoch` the epoch current at that record, and a signature of an epoch up to `untilEpoch` verifies under it. A removal rotates (§12.5), so the removed member's key verifies nothing sealed to a later epoch (in an open project, 1.11, a removal may not rotate: the key then verifies the current epoch until the next rotation, §14.4); a key change does not rotate (§14.3), so the old key also verifies annotations sealed to that epoch until the next rotation. Whoever holds a retired key can still sign revisions of epochs up to its `untilEpoch` and present them as written then (as for a removed processor's outputs, §6.2); the server must also accept the write, which a reference server refuses for any epoch but the current one. A reader MAY mark a revision verified under a retired key as written with an earlier key.

What it does not cover: the revision's status (submit, accept, reject: a review changes it without a revision; spec §6) and the time it was written are the server's word, and a server can still withhold or delete revisions. Processors' revisions are signed with §6.2, not this.

### 6.6 Processor claims (1.12)

A registration's token (spec §10) is a bearer secret the server issues; before 1.12 the admin's browser showed it once and a person carried it to the processor's machine. Since 1.12 a processor can collect it itself, by proving that it holds the keys the registration's `processor` record names (§13.3):

```
claim = "YGG1-CLAIM" ‖ u8(1) ‖ u8(len(origin)) ‖ origin ‖ x25519 ‖ ed25519 ‖ u64be(time)
σ     = SIG.sign(the processor's Ed25519 key, claim)
```

- `origin`: the server's origin as the processor addresses it, `http://` or `https://`, a lowercase host name or a bracketed IPv6 address, and an optional port; no path, no trailing slash; 1 to 255 ASCII bytes.
- `x25519`, `ed25519`: the processor's two public keys (32 bytes each); `σ` verifies under `ed25519`.
- `time`: when the processor signed, in milliseconds since the Unix epoch, at most 2⁵³−1.

An encoder MUST reject anything else (`invalid-argument`), and a decoder MUST reject as `malformed` a wrong domain string or version, a bad origin, a time over 2⁵³−1, and missing or trailing bytes. The domain string differs from `"YGG1-REC"`, `"YGG1-BUNDLE"`, `"YGG1-OUT"`, `"YGG1-EXPORT"`, `"YGG1-JOB"`, `"YGG1-SNAPSHOT"` and `"YGG1-ANNOT"` at its sixth byte.

**Verifying.** The server decodes the claim (`malformed`), verifies `σ` under the claim's own `ed25519` key (`authentication-failed`), and then MUST check that `origin` is one of its own, that `time` is within a few minutes of its clock, and that `time` is later than the last claim it accepted for that key, so a claim replays neither to another server nor to the same one. It hands out only the tokens of registrations whose `processor` record names both keys.

What it does not cover: the claim authenticates the caller to the server, not the server to the processor. The tokens it yields let the processor read its registrations' logs, which it MUST still verify against a trust anchor (§14.2); a processor that collected a registration without one trusts that log on first use, and grants made for the real project still open only under the real root (§6.1).

## 7. Object IDs

Clients and processors generate the IDs of the objects they encrypt, because the IDs are bound into the ciphertext. Since version 1.2 this includes the IDs of jobs and exports, which their parameters and an export's grants bind (§4.2, §4.3, §6.1). They MUST be UUIDv7 (RFC 9562 §5.7): a 48-bit Unix millisecond timestamp, version 7, 74 random bits and variant `10`. The server validates their format and uniqueness. Both reference implementations include a generator that does not depend on a standard-library UUIDv7.

## 8. Security notes

- One key per object. The derivation input contains the object ID, so two objects never share a derived key; sealed keys are random.
- Within one object, the chunk nonces are unique by construction (index and flag) and small-object nonces are random 24-byte values, so a nonce never repeats under one key in practice.
- Small-object AADs and chunk AADs have different lengths, so a small object can never be presented as a chunk or the reverse: version 1 AADs are 26 to 57 bytes, chunk AADs 61, and version 2 AADs 58 + `len(type)` bytes, at least 65 for the context-bound types (81 for `bound-export-parameters`, the longest). The version 2 formula gives 61 for a 3-byte type, so no context-bound type has, nor MAY have, a name of 3 bytes (note, 1.3; R1-I7).
- The header hash, asset ID, index and last flag in every chunk AAD give the STREAM guarantees: no reordering, no swapping between assets, no truncation, no extension.
- The server learns sizes (`L`, small-object lengths), epochs and key modes (spec §4, architecture §16).

## 9. Test vectors

Vectors live in [`vectors/`](vectors) as JSON with lowercase hex byte strings. They are generated deterministically by `packages/crypto/scripts/gen-vectors.ts` (`make gen`; CI fails on drift) and verified by both reference implementations.

- **`object-keys.json`:** `epochSecret`, `objectId` and the derived `key`.
- **`assets.json`:**
  - `positive[]`: `name`, `epochSecret`, `epoch`, `keyMode`, `assetId`, `key` (derived from the first two), `noncePrefix`, `plaintextLength`, `plaintextSha256` and `container`. The plaintext is the pattern `byte[k] = k mod 251`.
  - `negative[]`: `name`, `base` (a positive vector), `mutations` applied in order to the base container, optional `assetId` or `key` overrides, and the expected `error` code (§5). Mutations are `{ "op": "truncate", "length" }`, `{ "op": "swapChunks", "a", "b" }` (swap two chunks of equal length) and `{ "op": "splice", "offset", "deleteCount", "insert" }`.
- **`small-objects.json`:** `positive[]` with `key`, `type`, `objectId`, `revision`, `nonce`, `plaintext` and `sealed`; `negative[]` with a `base`, `mutations` (`splice`, `truncate`), optional `key`, `type`, `objectId` or `revision` overrides, and the expected `error`. Since 1.1 the positive vectors use version 1 types only (`job-parameters`, `annotation-draft`, `trust-store`, `draft-store`); in 1.0 they used `entity-meta`, `annotation-payload`, `manifest-text` and `audit-reason`, which are context-bound now. Two negatives open a version 1 object as a context-bound type (`invalid-argument`).
- **`hpke.json`:** `positive[]` with the recipient key pair, `ephemeralIkm` (input to the RFC 9180 `DeriveKeyPair` for the ephemeral key; only senders that accept a fixed ephemeral key can reproduce `sealed`), `purpose`, `subjectId`, `epoch`, the resulting `info`, `key` and `sealed`; `negative[]` with overrides and the expected `error`.
- **`rfc9180.json`:** the RFC 9180 test vector for this suite in base mode (from the CFRG repository), trimmed to the key pairs, the first encryptions and the exports.

### 9.1 Version 1.1 to 1.3 vectors

Generated by `packages/crypto/scripts/gen-v11-vectors.ts` after the part 2 vectors, whose signed log (`keys-log.json`) the signatures, statements and anchors reuse; both reference implementations check all of them, and `sdk/python-processor/tests/test_crypto_interop.py` cross-checks fresh objects, version 2 output signatures and statements live. Version 1.2 adds vectors to `small-objects-v2.json`, `hpke-bound.json` and `key-modes.json`. Version 1.3 adds `statements.json` and version 2 outputs to `output-signatures.json`, whose outputs it seals to epoch 2 since the log's processor is removed at epoch 2 (§6.2).

- **`small-objects-v2.json`:** `positive[]` of every context-bound type (each entity kind, an annotation on a series and a region on an annotation, every project-level type, the export types included, a job log line, since 1.2 `bound-job-parameters` and `bound-export-parameters`, and since 1.9 `annotation-log`) with `key`, `type`, `objectId`, `revision`, the `context` fields, its encoding `contextBytes`, the `aad`, `nonce`, `plaintext` and `sealed`, and optionally the `minRevision` the reader has seen. `negative[]` opens a base with `context` fields merged over the base's, or with overrides of `objectId`, `revision`, `key`, `minRevision` or `sealed` (a version 1 object), or with the version 1 reader (`reader`), and expects `error`: moved rows, another project, kind, target, task or job, a relabelled or rolled-back revision, versions 1 and 3, bad contexts; since 1.2 parameters of another job or export, of another destination, read as `job-log` or `export-parameters`, a version 1 `job-parameters` object, and a bad destination; since 1.9 a log batch of another session or another place, read as `job-log`, and a place out of range.
- **`hpke-bound.json`:** `positive[]` of both bound purposes and, since 1.2, `export-key-grant` (with its `exportId`), sealed to `hpke.json`'s processor key, with the `root`, `info`, `key` and `sealed` (fixed ephemeral keys, as in `hpke.json`); `negative[]` opens with another root, no root, an unbound purpose, a root on an unbound purpose, another subject or recipient, or a flipped bit, and since 1.2 with another export, no export, an export on a job grant, and a job grant opened as an export grant or the reverse.
- **`key-modes.json`:** `cases[]` of every kind, writer and key mode of §2.3 with the expected `error`, `null` when valid.
- **`output-signatures.json`:** the signer (`keys-log.json`'s processor: `processorId`, `processorSeed`, `processorPublicKey`) and `root`; `positive[]` for each output type, version 1 and (1.3, with a `statementHash`) version 2, with the `message` and `signature`, verified against the state `keys-log.json` replays to; `negative[]` with another signer, sealed key, object, revision, epoch, content, type, root or processor, or a flipped signature bit, and since 1.3 a version 2 signature read as version 1 or the reverse, another statement, and an output the removed processor sealed to the epoch after its removal (`rejected`); since 1.8 version 2 outputs of type `entity-meta` (a derived series' metadata and its asset's, under the asset container's sealed key) and their negatives (another revision, content or series, and either type read as the other).
- **`statements.json` (1.3):** export and job statements (§6.3) signed by members of `keys-log.json`, verified against the state it replays to. `positive[]` with the `fields`, the signer's `seed`, the `statement` and `signature`, and for jobs the `grants` and their `grantsDigest`; `negative[]` verifies a base with other expected fields (export, worker, processor, destination, days, parameters, targets, grants), another root, a signer who is not an admin (exports), was removed, never joined or signs with replaced keys, a flipped signature, a statement changed after signing, and malformed bytes (another domain or version, trailing bytes, zero days or epochs, a bad destination, targets out of order, repeated or of an unknown kind, a bad flag); `invalid[]` lists fields an encoder refuses.
- **`parameters-hash.json`:** the `epochSecret`, `noParameters` (the hash of a job without parameters) and `positive[]` with `parametersId`, the derived `key`, `plaintext`, `parametersHash` and `sha256`, the plain hash of version 1, which a reader MUST NOT accept (§4.2).
- **`log-anchors.json`:** replays from `seq` 1 of `keys-log.json`'s first `prefix` entries, or of `forgedEntries` (the operator's own history of the same project, which makes the real admin's keys an admin and registers the real processor's keys), against a `root` anchor and/or an `anchorSigner`; `positive[]` expects the replayed root, `negative[]` the `error`.

### 9.2 Version 1.5 vectors

Generated by `packages/crypto/scripts/gen-session-vectors.ts`; both reference implementations check them.

- **`session-messages.json`:** the `projectId`, `jobId`, `parametersId`, the epoch secret's seed label `epochSecretLabel` (the secret is SHA-256(`"YGG1 test vector "` ‖ label ‖ `" 0"`)), and the SHA-256 of the derived parameters' key and of the session key (§4.4), so the file holds no key bytes; `positive[]` with the `sender`, `seq`, `contextBytes`, `aad`, `nonce`, `plaintext` and `sealed`; `negative[]` opens a base as the other sender, at another `seq`, for another job, or under the parameters' key itself, and expects `error`; `invalid[]` lists a sender and `seq` values an encoder refuses.

### 9.3 Version 1.6 vectors

Generated by `packages/crypto/scripts/gen-v11-vectors.ts` with the 1.3 statements, whose signers and signed log (`keys-log.json`) they reuse; both reference implementations check them.

- **`snapshot-statements.json`:** snapshot statements (§6.4) signed by members of `keys-log.json`, verified against the state it replays to; `entries` (in any order) with their `entriesDigest`, and `notesCiphertext` whose SHA-256 the statements name. `positive[]` with the `fields`, the signer's `seed`, the `statement` and `signature`, since 1.15 also by a signer demoted, and with an admin's key replaced, after the statement's manifest version; `negative[]` verifies a base with other expected fields (snapshot, manifest version, consensus, an entry missing, another revision, notes), another root, a signer who is not an admin, was removed, never joined or signs with replaced keys, a flipped signature, a statement changed after signing, and malformed bytes (trailing or missing bytes, another domain or version, an export statement, manifest version or count 0, a bad flag); `invalid.statement` lists fields an encoder refuses and `invalid.entries` entry lists the digest refuses (none, an object twice, an annotation at revision 0, a series at a revision, an unknown kind).

### 9.4 Version 1.7 vectors

Generated by `packages/crypto/scripts/gen-v11-vectors.ts` after the 1.6 vectors, with the same signers and signed log (`keys-log.json`); both reference implementations check them.

- **`annotation-signatures.json`:** annotation signatures (§6.5) verified against the state `keys-log.json` replays to, in which bob's old key is retired at epoch 2 and carol's at epoch 1. `positive[]` with the `fields` (signer, author, annotation, revision, epoch, context, consensus, `derivedFrom` in any order, payload), the signer's `seed`, the `message`, the `signature` and whether it verifies under the signer's `current` key (a reader's annotation, a consensus, a region, a migrated revision, bob's old key at epoch 2, carol's key at epoch 1), and since 1.15 whether that key was an `admin`'s (migrations by alice before and after her demotion, by epoch and by manifest version, and with bob's old key); `negative[]` verifies a base with other fields (another signer named, another author, a migration presented as the signer's own, annotation, revision, epoch, target, task, project, payload, consensus rule, a dropped input), another root, a retired key past its epoch (`authentication-failed`), a removed member past her removal or someone who never joined (`rejected`), and a flipped or short signature; `invalid[]` lists fields an encoder refuses.

### 9.5 Version 1.12 vectors

Generated by `packages/crypto/scripts/gen-claim-vectors.ts`; both reference implementations check them.

- **`processor-claims.json`:** processor claims (§6.6). `positive[]` with the processor's Ed25519 `seed`, the `fields` (`origin`, both public keys, `time` in milliseconds), the encoded `claim` and its `signature`, among them an origin with a port and one with an IPv6 address; `negative[]` verifies a `claim` with a `signature` and expects `error`: another signer, a claim naming another key, a flipped signature, the time or the X25519 key changed after signing (`authentication-failed`), another domain or version, trailing or missing bytes, an uppercase origin (`malformed`); `invalid[]` lists fields an encoder refuses (an origin with a path, without a scheme, with another scheme, in uppercase or too long, a negative or fractional time).

# Part 2: key management

## 10. Identity keys

Every user has an **identity**: an X25519 key pair for receiving keys (HPKE recipient) and an Ed25519 key pair for signing log records (§13). The client generates both from the CSPRNG, independently, in the browser.

- **Public identity:** the two 32-byte public keys, written `x25519` and `ed25519`.
- **Identity secret:** `x25519 private key (32) ‖ ed25519 seed (32)`, 64 bytes. The Ed25519 key pair is derived from its seed as RFC 8032 specifies.
- The Ed25519 key signs log records (§13), bundle updates (§11.5), since 1.3 export and job statements (§6.3, `"YGG1-EXPORT"` and `"YGG1-JOB"`) and since 1.6 snapshot statements (§6.4, `"YGG1-SNAPSHOT"`), and nothing else. A processor's Ed25519 key signs its outputs (§6.2, `"YGG1-OUT"`) and nothing else. A future use MUST sign messages with a leading domain string different from `"YGG1-REC"`, `"YGG1-BUNDLE"`, `"YGG1-OUT"`, `"YGG1-EXPORT"`, `"YGG1-JOB"` and `"YGG1-SNAPSHOT"`, and none of them a prefix of another.

A user who loses every way to unlock gets a new identity: since 1.4 they start over themselves, signed in with an email code, or an operator resets the identity (spec §8 option D). Projects learn the new keys only through a confirmed key change (§14.3), in which an admin compares a safety code with the person: with the email code the only factor of sign-in, that comparison is what stops someone who took over the mailbox (§14.4).

### 10.1 Trust-store key

A client keeps what it has verified (pinned roots, replayed log states, member keys it has seen; §14.2, §14.3) on the device, encrypted under a key derived from the identity:

```
TK = HKDF(ikm = identity secret, salt = empty, info = "YGG1 trust-store" ‖ userId)
entry = smallObject(key = TK, plaintext = state, type = "trust-store", objectId, revision = 0)
```

The plaintext format is the client's own; it never leaves the device. A new identity derives a new `TK`, so its client starts from first contact again.

**Kinds of entries (1.3, R1-I2).** Project IDs are chosen by the server, so a project's ID can equal the user's ID, and an entry of one kind can then be read or overwritten as one of another. A client MUST keep entries of different kinds apart where it stores them (a separate store, or a storage key that names the kind), and MUST check that what it opens is of the kind it asked for; the object ID alone does not separate them.

### 10.2 Draft-store key

Work in progress that has no epoch key yet, such as the manifest draft of a project being set up, is kept on the device under a second key derived from the identity:

```
DK = HKDF(ikm = identity secret, salt = empty, info = "YGG1 draft-store" ‖ userId)
entry = smallObject(key = DK, plaintext = draft, type = "draft-store", objectId, revision = 0)
```

As with §10.1, the plaintext format is the client's own and never leaves the device, and a new identity starts without drafts.

**Kinds of drafts (1.3, R1-L11).** A client that keeps several kinds of drafts (a project's manifest, an upload being resumed, an export form, kept descriptors) MUST keep each kind apart where it stores them, as for the trust store, and MUST NOT tell kinds apart by altering an ID (such as flipping bits of a project ID), since a server-chosen ID can produce the altered ID of another kind. A reader MUST check that a draft it opens is of the kind it asked for.

### 10.3 Index cache

A client on a **trusted device** (one with a `device` slot, §11.2) MAY keep a project's decrypted index (the plaintext of its rows' `enc_meta`) on the device, sealed under the device key:

```
entry = u8(1) ‖ iv ‖ AES-GCM(deviceKey, iv, A, index)
```

`iv` is 12 random bytes per write and `A` is the small-object AAD of §4 with type `index-cache`, object ID the project ID and revision 0. A reader MUST reject an entry shorter than 29 bytes or of another version (`malformed`) and treat a failed open as `authentication-failed`. The plaintext format is the client's own. A device without a device slot keeps no index, and removing the device slot deletes the entries with the key.

### 10.4 Annotation drafts

A client MAY keep unsaved work on an annotation on the device, so a closed tab or a lost connection loses nothing (spec §12). The draft is sealed under the **annotation's own object key**, derived for the epoch current when it is written (§2.1), and stored with that epoch:

```
K = KDF(S_e, annotation ID)
entry = (epoch e, smallObject(key = K, plaintext = draft, type = "annotation-draft", objectId = annotation ID, revision = 0))
```

The annotation ID is the one the client generated for the annotation (§7), before or after the server stores it. The plaintext format is the client's own and never leaves the device; what reaches the server is a new `annotation-payload` revision, sealed separately. A reader that holds no key of the entry's epoch keeps the entry and reports it; one that fails to open MUST NOT be used.

### 10.5 Labelmap drafts

A client MAY keep a labelmap mask that is not uploaded yet on the device too (spec §12), so strokes painted since the last upload survive a closed tab, a crash, a lost connection, or the keys locking. The mask is sealed under the **object key of the mask asset it will be uploaded as**: the client draws that asset's ID (a UUIDv7, §7) before the upload, derives its key for the epoch current when the draft is written (§2.1), and stores the draft with that epoch:

```
K = KDF(S_e, asset ID)
entry = (annotation ID, asset ID, epoch e,
         smallObject(key = K, plaintext = draft, type = "labelmap-draft", objectId = asset ID, revision = 0))
```

- The annotation ID is the one the client uses for the annotation the mask belongs to (§10.4); a client keeps at most one labelmap draft per annotation, so a newer draft replaces an older one.
- Once an upload starts under the asset ID, later strokes go to a draft under a new asset ID: an uploaded asset is never written again. If a draft's asset was uploaded but no annotation revision names it yet, a client re-uploads the restored mask under a new ID rather than reuse it.
- The same key `K` later seals the asset container (§3). The small object's AAD (25 to 57 bytes) never equals a chunk AAD (61 bytes), and the type keeps it apart from any other small object under `K`.
- A client deletes the draft once the server holds an annotation revision naming the draft's asset (or the reader discarded the strokes).

The plaintext format is the client's own and never leaves the device. The reference client writes `u32be(n) ‖ header ‖ mask`, where `header` is `n` bytes of UTF-8 JSON (the task and target, the asset IDs of the server masks the strokes were painted on, when it was written, and the annotations the mask was made from) and `mask` the gzipped NIfTI-1 file the upload would send (`specs/geometry/volume-v1.md` §6). A reader that holds no key of the entry's epoch keeps the entry; one that fails to open MUST NOT be used.

### 10.6 Review drafts

A reviewer's client MAY keep a verdict in progress on an annotation on the device too (spec §6, §12): the reason being typed, and a verdict confirmed but not yet accepted by the server (offline, or a session that ended), so neither is lost. The draft is sealed under the **reviewed annotation's object key** derived for the epoch current when it is written (§2.1), whoever wrote the annotation, and stored with that epoch:

```
K = KDF(S_e, annotation ID)
entry = (epoch e, smallObject(key = K, plaintext = draft, type = "review-draft", objectId = annotation ID, revision = 0))
```

- Review drafts are kept apart from annotation drafts (§10.4), one per reviewed annotation: a reviewer may review an annotation of their own while also keeping a draft of it.
- The type keeps the draft apart from any other small object under `K`. What reaches the server is the verdict with its reason as an `audit-reason` (§4.1), sealed separately.
- A client deletes the draft once the server holds the verdict (or the reviewer discarded it).

The plaintext format is the client's own and never leaves the device; the reference client writes UTF-8 JSON (the reason, and the verdict and the annotation revision it was given on when one waits to be sent). A reader that holds no key of the entry's epoch keeps the entry; one that fails to open MUST NOT be used.

## 11. Key bundles

The server stores the identity secret only inside a **key bundle**, which one or more **slots** unlock.

### 11.1 Bundle

The client draws a random 32-byte **bundle key** `BK` and seals the identity secret as a small object (§4):

```
bundle = smallObject(key = BK, plaintext = identity secret, type = "key-bundle", objectId = userId, revision = 0)
```

To open a bundle, a reader MUST check that the plaintext is 64 bytes (`malformed`) and that the public keys derived from it equal the user's published public keys (`authentication-failed`).

### 11.2 Slots

A slot is `(kind, slotId, wrapped)`: `slotId` is a UUIDv7 chosen by the client, and `wrapped` holds `BK` under a slot key. Every slot of a bundle opens to the same `BK`. A bundle has at least one slot; adding a slot needs `BK` (an unlocked bundle), and removing one is dropping it.

| Kind | Slot key | `wrapped` |
| --- | --- | --- |
| `device` | a non-extractable AES-GCM-256 `CryptoKey` kept by the client | `u8(1) ‖ iv ‖ AES-GCM(deviceKey, iv, A, BK)` |
| `password` (1.13) | from a password (§11.3) | `u8(1) ‖ salt ‖ smallObject(key = slot key, plaintext = BK, type = "key-slot-password", objectId = slotId)` |

For a password slot, `salt` is 16 random bytes drawn when the slot is made, so `wrapped` is 1 + 16 + 41 + 32 = 90 bytes; a reader MUST reject another length or version (`malformed`). For a device slot, `iv` is 12 random bytes and `A` is the small-object AAD of §4 with type `key-slot-device`, object ID `slotId` and revision 0, so `wrapped` is 1 + 12 + 32 + 16 = 61 bytes. A reader MUST reject another length or version (`malformed`) and treat a failed AES-GCM open as `authentication-failed`. In every kind, a failed open means the slot key is wrong.

### 11.3 Slot keys

- **Device.** The client creates the AES-GCM key with `extractable: false` and stores it in IndexedDB; it never leaves the device. No derivation is involved.
- **Password (1.13).** The password is normalized to Unicode NFKC and encoded as UTF-8 (`pw`); it MUST NOT be empty. With the slot's `salt`:
  `S = Argon2id(password = pw, salt = salt, t = 3, m = 65536 KiB, p = 1, length = 32)` (RFC 9106, version 0x13), and the slot key is
  `HKDF(ikm = S, salt = salt, info = "YGG1 key-slot password" ‖ slotId)`.
  To unlock, the client reads `salt` from `wrapped`, so the same `S` serves every slot made with that salt and only the slot ID tells their keys apart. A wrong password fails the small-object open (`authentication-failed`).

### 11.4 Storage

The server stores, per user, the public identity, the bundle, and per slot its kind, ID, `wrapped` and, for a `passkey-prf` slot, the credential ID. None of it reveals a key without a slot secret.

### 11.5 Bundle updates

Once an account has a public identity, a change to its bundle or slots (adding or removing a way to unlock, a device approved by another, §11.6) is signed by the identity, so that a session alone (an email code) cannot replace or wipe them. The first bundle of an identity carries no signature: nothing is stored to sign with. Changing the public identity itself is not an update; it takes an identity reset (§10).

A set of keys `k` (the public identity, the bundle and its slots, as the server stores them) has a canonical encoding and a digest:

```
keys(k) = "YGG1-KEYS" ‖ u8(1) ‖ userId ‖ x25519 ‖ ed25519 ‖ u16be(len(bundle)) ‖ bundle ‖ u8(n) ‖ slot_1 ‖ … ‖ slot_n
slot    = u8(len(kind)) ‖ kind ‖ slotId ‖ u16be(len(wrapped)) ‖ wrapped ‖ u16be(len(credentialId)) ‖ credentialId
D(k)    = H(keys(k))
```

- `kind` is the slot kind of §11.2 in ASCII, the withdrawn `passkey-prf` included; `credentialId` is the raw credential ID of a `passkey-prf` slot and empty for the other kinds.
- The slots are ordered by `slotId` bytes, ascending, whatever order they are sent or stored in. `n` is 1 to 16, `bundle` 1 to 4096 bytes, `wrapped` 1 to 1024 bytes and a credential ID 1 to 1023 bytes. An encoder MUST reject anything else, two slots with one ID, a credential ID on a slot that is not a `passkey-prf` slot and a `passkey-prf` slot without one (`invalid-argument`).

An update from the stored keys `p` to the keys `k` is signed with the Ed25519 key of the stored identity:

```
message = "YGG1-BUNDLE" ‖ u8(1) ‖ userId ‖ D(p) ‖ D(k)
σ       = SIG.sign(identity Ed25519 key, message)
```

The server stores `k` only if `σ` verifies under the stored `ed25519` (`authentication-failed`), `D(p)` is the digest of what it stores at that moment and `k` keeps the stored public keys. Binding `D(p)` makes a signature good for one transition only: it cannot be replayed once the keys have changed, nor applied to keys the signer never saw. The message starts with a different domain string than a log record's (`"YGG1-REC"`, §13.1), so neither can stand for the other.

Restored keys (note, 1.2; review finding G2-I4): "once the keys have changed" holds only while the stored keys never return to an earlier state. A server that puts back keys an update replaced (the reference server's `ygg-admin restore-keys`, or a database rollback) makes every update signed from those keys verify again, so whoever kept such an update can re-apply it. It re-applies a transition the identity signed, never a new one. Nothing in the format detects it; the reference server records each restore in the instance audit chain (`user.keys-restore`).

### 11.6 Device approval (1.4)

A device that cannot unlock (a new browser, the password forgotten) gets the bundle key from a trusted device of the same account. The server relays four messages and sees only public values and one HPKE ciphertext. Let `N` be the new device, `T` the trusted one, `userId` the account and `requestId` a UUIDv7 that `N` draws.

1. `N` generates an ephemeral X25519 key pair `(skN, pkN)` and sends `requestId` with the **commitment**
   `C = H("YGG1-APPROVE" ‖ u8(1) ‖ userId ‖ requestId ‖ pkN)`.
   The server gives the request a short code to type and `N` shows it with a QR code of a link that carries it.
2. `T` (unlocked, the person types the code or opens the link) reads `C` and only then draws a 32-byte **nonce** `r` and sends it.
3. `N` reads `r` and only then reveals `pkN`.
4. `T` reads `pkN` and MUST check it against `C` (`authentication-failed`). Both devices show the **verification code**
   `u32be(H("YGG1-APPROVE" ‖ u8(2) ‖ userId ‖ requestId ‖ pkN ‖ r)[0..4]) mod 10⁶`, as six decimal digits with leading zeros.
5. Only when the person confirms on `T` that both codes match, `T` sends
   `wrapped = HPKE.seal(pkN, BK, purpose = "device-approval", subject = requestId, epoch = 1)` (§6.1).
6. `N` opens `wrapped` with `skN` and opens the bundle with `BK` (§11.1, which checks the published identity). It creates its own `device` slot and stores it as a bundle update signed by the identity it now holds (§11.5), then forgets `skN`.

The order is what makes six digits enough: a server that puts its own key `pkS` in place of `pkN` must commit to it before it sees `r`, and must choose the nonce it shows `N` before it sees `pkN`, so it cannot steer either device's code; two different keys show the same code with probability 10⁻⁶ per attempt. The person must compare the codes on both screens. The new device learns the bundle key, so it can open every copy of the bundle, as any slot can (§11.5, architecture §16); approving a device is giving it the identity.

## 12. Project epochs

### 12.1 Epoch keys

Each project key **epoch** `e ≥ 1` has an X25519 key pair: the private key `sk_e` is 32 random bytes and `pk_e` its public key. An admin's client creates epoch 1 with the project and each later epoch on rotation. An `epoch` record (§13) publishes `pk_e`; nothing else makes a public key an epoch key.

### 12.2 Epoch secret

```
S_e = HKDF(ikm = sk_e, salt = empty, info = "YGG1 epoch-secret" ‖ projectId ‖ u32be(e))
```

`S_e` derives the object keys of mode `derived` (§2.1).

### 12.3 Wraps

`sk_e` is HPKE-sealed (§6) with purpose `epoch-key`, subject the project ID and epoch `e` to the X25519 key of every member, and since version 1.1 with purpose `bound-epoch-key` (bound to the project's log root, §6.1) to the X25519 key of every processor with full-project access, and since version 1.10, in an open project (§13.3), with purpose `bound-epoch-key` to the escrow key of the log's `escrow` record. A wrap is 80 bytes. The opener MUST check that the public key of the opened `sk_e` equals `pk_e` from the log (`rejected` otherwise).

### 12.4 Chain

When epoch `e + 1` is created, `sk_e` is HPKE-sealed with purpose `epoch-chain`, subject the project ID and epoch `e` to `pk_{e+1}`. The server keeps one chain entry per earlier epoch, so a holder of the newest `sk_n` opens `sk_{n−1}`, then `sk_{n−2}`, and so on, and needs only the wrap of the newest epoch.

A reader takes the wrap `(n, key)` and the chain entries newest first. It MUST reject (`malformed`) entries whose epochs are not `n − 1, n − 2, …` in turn, MUST open each entry with the key opened just before it, and MUST check every opened key against its `pk_e` from the log (`rejected`). The chain MAY stop before epoch 1.

### 12.5 Rotation

Removing a member, or a processor with full-project access, rotates the epoch, except (1.11) a member's removal in an open project (§13.3), whose epoch key the server holds anyway: there the rotation is optional, and the removed member's key is retired with the current epoch (§6.5). The admin's client:

1. generates `(pk_{e+1}, sk_{e+1})` and seals the chain entry for `sk_e`;
2. wraps `sk_{e+1}` to every remaining member and full-project processor, as the replayed log lists them (§14), and (1.10) to the escrow key if the log has an `escrow` record;
3. signs an `epoch` record for `e + 1` on the current log head.

The server stores the record, the chain entry and the wraps in one transaction, and only if the record continues the head (§14.1). From then on it rejects writes under epoch `e`.

**A removal without its rotation (1.2, G2-I2).** The server requires the rotation, but a malicious server can append the signed `removal` and drop the `epoch` record, so that clients keep writing under an epoch the removed member or processor holds. A client sees this in its own replay: a `removal` of a member, or of a processor with full-project access, that is not followed by an `epoch` record. Since 1.11 a member's removal counts only in an end-to-end encrypted project: a log with an `escrow` record needs no rotation after one. Such a client SHOULD NOT seal new data under the current epoch until an `epoch` record follows, and SHOULD tell the user why. A server that withholds both records is not detected this way (§14.4).

## 13. Signed records

Project admins sign every change to membership, keys, the manifest and processors. The records form one hash-chained log per project (§14).

### 13.1 Encoding

```
record = "YGG1-REC" ‖ u8(1) ‖ u8(len(type)) ‖ type ‖ projectId ‖ u32be(seq) ‖ previous ‖ signer ‖ field_1 ‖ … ‖ field_k
field  = u16be(len(value)) ‖ value
```

- `"YGG1-REC"` is 8 ASCII bytes and 1 the record version.
- `type` is a name from §13.3.
- `projectId` and `signer` (the signing user's ID; for a record the server signs, 1.11 and 1.16, the project ID) are 16-byte UUIDv7.
- `seq` is the record's position in the log, from 1.
- `previous` is `H` of the record at `seq − 1`, or 32 zero bytes when `seq` is 1.
- The fields follow in the order §13.3 lists them. Each value has one of these kinds:

  | Kind | Value |
  | --- | --- |
  | `id` | a 16-byte UUIDv7 |
  | `id?` | empty, or a 16-byte UUIDv7 |
  | `key` | a 32-byte X25519 or Ed25519 public key |
  | `hash` | a 32-byte SHA-256 |
  | `u32` | `u32be`, 1 to 2³²−1 |
  | `role` | 1 to 32 bytes of `[a-z0-9-]` |
  | `local-id` | a manifest `LocalId` (common/v1): ASCII `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` |
  | `email` | 1 to 254 bytes of UTF-8, in the form the server uses for accounts (trimmed, lowercase); decoders check the length and the UTF-8, not the form, which the signing admin's client writes (note, 1.3; R1-I7) |
  | `access` | ASCII `per-job` or `full-project` |

A decoder MUST reject as `malformed` a wrong magic or version, an unknown type, a value outside its kind, a missing or extra field and trailing bytes. The encoding is canonical: decoding a record and encoding the result gives the same bytes. The record is self-describing; no JSON canonicalisation is involved.

### 13.2 Signature and hash

`σ = SIG.sign(signer's Ed25519 key, record)`, 64 bytes. The **record hash** is `H(record)`; it links the next record and identifies the record in pins (§14.2). The server stores the record bytes and `σ` exactly as received (common/v1 `SignedRecord`) and checks them structurally; clients and processors verify them by replaying the log.

### 13.3 Record types

| Type | Fields | Meaning |
| --- | --- | --- |
| `genesis` | `x25519` key, `ed25519` key | Starts the project log. The signer is the project creator, and the keys are the creator's public identity. |
| `invitation` | `invitationId` id, `email` email, `role` role | An admin invites someone by email. |
| `member-key` | `userId` id, `invitationId` id?, `x25519` key, `ed25519` key | Binds a user's public identity in this project. With an invitation ID it admits the invitee; with an empty one it records a confirmed key change of a member (§14.3). |
| `role-change` | `userId` id, `role` role | Changes a member's role. A change to or from `admin` promotes or demotes. |
| `removal` | `subjectId` id | Removes a member, revokes a pending invitation, or removes a processor; since 1.3 one log never uses one ID for two of them (§14.1). |
| `epoch` | `epoch` u32, `publicKey` key | Publishes `pk_e` (§12). |
| `manifest` | `version` u32, `sha256` hash | Publishes a manifest version: the SHA-256 of the exact UTF-8 bytes of the manifest document as the server stores and serves them. |
| `escrow` (1.10) | `x25519` key | Makes the project open (not end-to-end encrypted): the server's X25519 escrow key, to which every epoch key is also wrapped (§12.3), so that the server can wrap the project key to members itself. Only before the first `epoch` record, and once. |
| `escrow-signer` (1.11) | `ed25519` key | In an open project, names the server's Ed25519 key, which signs `escrow-admission` records. Once, at any epoch after the `escrow` record. |
| `escrow-admission` (1.11) | `userId` id, `invitationId` id, `x25519` key, `ed25519` key | In an open project, the server admits the invitee of a pending invitation with these keys, as a `member-key` record with that invitation would, except an invitation as `admin`. The signer field is the project ID and the signing key the log's escrow signer. |
| `processor` | `processorId` id, `entryId` local-id, `descriptorSha256` hash, `x25519` key, `ed25519` key, `access` access | Registers a processor: the registration ID (chosen by the admin's client; it becomes the server's processor ID), the pipeline step (before the log's first `pipeline` record, 1.14, the manifest entry), the SHA-256 of the exact descriptor bytes, the processor's public keys and its access mode. |
| `pipeline` (1.14) | `version` u32, `sha256` hash | Publishes a version of the project's pipeline (`specs/pipeline/v1`): the SHA-256 of the exact UTF-8 bytes of the pipeline document as the server stores and serves them. |

`admin` is the only role the log interprets. Other roles (`annotator`, `viewer`, later custom ones) are recorded as permission-bundle names (spec §2). Per-member flags and site scope are enforced by the server alone and are not signed.

### 13.4 The server as an admin of an open project (1.16)

In an open project the server holds the project key (§12.3), so making its members wait for an admin's client protects nothing. There the server MAY be an admin of the log, under rules that keep it out of every other project:

- **Who it is.** Its member ID is the project's ID, which no account has. Its keys are the ones the log's `escrow` (`x25519`) and `escrow-signer` (`ed25519`) records name, so the log binds the server once, whichever role a record gives it: a job statement whose signer is the project (§6.3) verifies under the same key.
- **Made one by an admin.** An admin's client signs, in order: an `escrow-signer` record if the log has none; an `invitation` with the role `admin` and the email `server` (never an address, so no person can be taken for it); a `member-key` record that binds the server's keys, under the project's ID, to that invitation. It MUST do so only when the log it verified has an `escrow` record, never on the server's word, and MAY do so without asking: the server gains no access it lacks. It takes the keys from the log; only the key of a missing `escrow-signer` record comes from the server.
- **Or the founder.** The server MAY start a log itself: its `genesis` record, an `escrow` record and an `escrow-signer` record naming the same keys, then epoch 1 and the invitation of the project's first admin.
- **What it signs.** As an admin, any record an admin may sign. The reference server signs only `member-key` records (admitting whoever has a pending invitation, admins included, and binding the new keys of a member who started over, an admin's only once a superadmin of the installation confirmed that it was them), and, when a superadmin of the installation appoints an admin, an `invitation`, a `removal` of that person's earlier invitation or a `role-change`. It makes no epoch after the first.
- **What clients do with it.** A new epoch is wrapped to the server as to every member (§12.3). Clients SHOULD show the server as itself, never in a list of people.

## 14. The signed log

### 14.1 Replay

A project's records form one log, `seq` 1, 2, 3, …, each linked to the one before by `previous`. The server appends a record only if its `seq` is the head's plus one and its `previous` is the head's hash (compare-and-swap). A client that loses the race re-reads the log, re-checks its action against the new state and signs again.

Replaying the log yields the **log state**:

- `root`: the hash of the `genesis` record;
- `head`: the `seq` and hash of the last record;
- `members`: user ID → role, `x25519`, `ed25519`;
- `formerMembers` (1.3): the user IDs of members the log removed;
- `retiredKeys` (1.7): per user ID, each `ed25519` key a `member-key` record without an invitation replaced or a `removal` ended, with `untilEpoch`, the current epoch at that record (0 before the first epoch), oldest first (§6.5);
- `formerAdmins` (1.15): per user ID, each `ed25519` key that stopped being an admin's because a `member-key` record without an invitation replaced it, a `role-change` gave the admin another role or a `removal` removed them, with `untilEpoch` and `untilManifest`, the current epoch and manifest version at that record (0 before the first of each), oldest first (§6.3, §6.4, §6.5);
- `invitations`: invitation ID → email, role, and status `pending`, `accepted` or `revoked`;
- `processors`: processor ID → entry ID, descriptor hash, keys, access, and whether it is active; for a removed one (1.3), `removedEpoch`, the current epoch when it was removed (0 before the first epoch);
- `epochs`: `e` → `pk_e` and the hash of its `epoch` record; the current epoch is the highest;
- `manifest`: the latest version and hash;
- `pipeline` (1.14): the latest pipeline version and hash, or none;
- `escrow` (1.10): the escrow key of the log's `escrow` record, or none (an end-to-end encrypted project);
- `escrowSigner` (1.11): the key of the log's `escrow-signer` record, or none.

The **admin set** is the members whose role is `admin`. A replayer applies each record `r` with signature `σ` in order:

1. Decode `r` (`malformed`). Its project ID MUST be the project's, its `seq` the head's plus one (1 for the first) and its `previous` the head's hash (zeros for the first), else `rejected`.
2. The record at `seq` 1 MUST be a `genesis`, and a `genesis` MUST be at `seq` 1 (`rejected`). The signing key is the `genesis` record's own `ed25519`; for an `escrow-admission` (1.11) the signer MUST be the project ID and the log MUST have an escrow signer, the signing key (`rejected`); for any other record the signer MUST be in the admin set (`rejected`) and the signing key is that admin's current `ed25519`. Verify `σ` (`authentication-failed`). An `escrow-admission` never counts for an admin-key anchor (§14.2).
3. Apply the record. Any rule it breaks is `rejected`:
   - `genesis`: `root` is the record hash; if a root was pinned, it MUST be equal. The signer becomes a member with role `admin` and the record's keys.
   - `invitation`: the invitation ID MUST be new, as an invitation ID and (1.3) as any other ID of the log: not a member's or former member's user ID, nor a processor ID. It becomes `pending`.
   - `member-key` with an invitation ID: the invitation MUST be `pending`, the user MUST NOT be a member, and (1.3) the user ID MUST NOT be an invitation ID or a processor ID of the log. The user becomes a member with the invitation's role and the record's keys; the invitation becomes `accepted`. A former member admitted again keeps their user ID.
   - `escrow-admission` (1.11): as a `member-key` with an invitation ID, and the invitation's role MUST NOT be `admin`.
   - `member-key` without one: the user MUST be a member. Their keys are replaced, and (1.7) the replaced `ed25519` key is retired with the current epoch.
   - `role-change`: the user MUST be a member and the role MUST differ from theirs.
   - `removal`: the subject MUST be a member (who is removed and becomes a former member, and (1.7) whose `ed25519` key is retired with the current epoch), a `pending` invitation (which becomes `revoked`) or an active processor (which becomes inactive, with `removedEpoch` the current epoch).
   - After a `role-change` or `removal`, the admin set MUST NOT be empty.
   - `epoch`: `epoch` MUST be the current epoch plus one (1 for the first).
   - `manifest`: `version` MUST be the latest plus one (1 for the first).
   - `pipeline` (1.14): `version` MUST be the latest plus one (1 for the first).
   - `escrow` (1.10): the current epoch MUST be 0 and the log MUST NOT have an escrow key yet. The record's key becomes the escrow key. A project keyed without one therefore stays end-to-end encrypted for good.
   - `escrow-signer` (1.11): the log MUST have an escrow key and MUST NOT have an escrow signer yet. The record's key becomes the escrow signer.
   - `processor`: the processor ID MUST be new, as a processor ID and (1.3) as any other ID of the log: not a member's or former member's user ID, nor an invitation ID. The processor becomes active.
4. The head becomes `(seq, H(r))`.
5. After the last record (1.16): if the project's own ID is a member, the log MUST have an escrow key and an escrow signer, and they MUST be that member's `x25519` and `ed25519` (`rejected`). So an end-to-end encrypted log never has the server as a member, not even by an admin's own record.

Replay is all-or-nothing: on any error the replayer keeps the state it had before the batch.

**One ID namespace (1.3, review finding R1-M2).** A `removal` names its subject by ID alone. User IDs are the server's account IDs, while invitation and processor IDs are drawn by admins' clients and are public in the log, so before 1.3 a server could give a new account the ID of an existing invitation or processor: an admin who then removed "the processor" removed that member (and kept wrapping new epoch keys to the processor), one who revoked "the invitation" removed the member and left the invitation pending for the server to complete with keys of its own, and a client listing the removal called it something else. Since 1.3 an ID once used in a log, for a member (removed or not), an invitation (of any status) or a processor (active or not), is never used for another kind, so every removal means one thing. An admin's client SHOULD also refuse, before it signs anything, a candidate whose user ID is an invitation or processor ID of the log, and a client that lists what a record changed MUST read it against the state just before that record.

### 14.2 Pinning

- **Root.** On first contact a client replays the log from `seq` 1 and pins the root for the project (trust on first use). A later replay from `seq` 1 MUST reproduce the pinned root. A different root is a different project history: the client MUST stop using the project and alert the user, and MUST NOT re-pin silently.
- **Checking a root (1.2).** A first contact is checked, and a different root is accepted, only by comparing a **project safety code** (§15.1) with an admin the user knows out of band: the user's client computes it over the root it replayed, the admin's client over the root it has pinned for the project. A client MUST NOT re-pin a different root before the user compared a matching project safety code with an admin of the new history, and SHOULD offer the same comparison after a first contact. An identity safety code (§15) does not check a root: a forged history can list the real admin's real keys (G2-H1).
- **What a code cannot check (1.3, review finding R1-M1).** A project safety code binds the root, that is the genesis record, and none of the records after it. A history that keeps the root but ends before the pinned head (a rollback) or leaves it (a fork of the same root) gives the same code as the real one, so comparing a code says nothing about it. A client MUST NOT clear such an alert by comparing a code: only a log that contains the pinned head (the same `seq` and record hash) and continues from it clears it, as reading the log again does once the server stops withholding or rewriting records. Re-pinning after a code comparison is for a history with another root (and for an entry whose pinned head was lost, with the limits of a first contact); otherwise a rollback would undo removals, rotations and revocations the member had already verified.
- **Founding (1.16).** An admin's client that makes the first epoch of a project meant to be end-to-end encrypted MUST check, on the log it verified, that it founded that log itself: the only member is its own user, bound to its own keys, and there is neither an `escrow` nor an `escrow-signer` record. Otherwise it MUST NOT make the epoch: a server that started the history, or named its key in it, would be given the project key. A client that keys an open project checks that the `escrow` record is there.
- **Head.** A client keeps its replayed state (encrypted at rest, architecture §4.7) and continues from its head. Records that do not continue from it are a fork, a rewrite or a replay: `rejected`, and the client alerts. Admins' wraps for new epochs therefore only ever go to keys the log names.
- **An open project's restored history (1.15).** The server holds an open project's key and answers for its history, and after a restore from a backup that history ends before the pinned head, or leaves it. A client or processor MAY then replay the log from `seq` 1 and pin it in place of the old one, without an alert, if every record verifies from the pinned root and the state has an `escrow` key, the same one the pinned state had if the client kept it. It SHOULD drop what it kept of the later history (revisions seen, epoch keys). A log without `escrow` never qualifies, and none can gain it: the record is an admin's, before the first epoch (§13.3). So an end-to-end encrypted project's rollback or fork keeps its alert.
- **Processors** have no safety codes, so since version 1.1 a processor MUST be configured with a **trust anchor** obtained out of band from an admin (the registration dialog shows it): the project's **root**, or the Ed25519 public key of an **admin**. On first contact it replays the log from `seq` 1 and MUST refuse it (`rejected`) unless it matches the anchor:
  - a root anchor: the hash of the `genesis` record equals it;
  - an admin-key anchor: at least one record of the replay is signed by that key, verified as an admin's signature (§14.1). Every record's `previous` chains back to the genesis record, so such a signature commits to the root; a forged log can list the admin's public key, but cannot carry a record that admin signed.

  Only then does it pin the root. A pinned root that differs from a configured root anchor is an error, never a reason to re-pin. Trust on first use without an anchor is allowed only when the processor's operator opts in explicitly, accepting that a server could show the processor a forged log at first contact. The processor then checks that its own `processor` record is present and active, and follows `GET …/log` from its head (specs/processor/api-v1.md). Before sealing to `pk_e` it checks the context's epoch record: its hash MUST equal the logged hash of the current epoch's record. It opens only bound grants and wraps (§6.1) under its pinned root and signs every output (§6.2) over that root.

### 14.3 Key changes and automatic wraps

- **Automatic wraps.** An admin's client MAY sign a `member-key` record and wrap the current epoch key without asking only for a `pending` invitation whose invitee keys it has never seen before, in any project. In an open project with an escrow signer (1.11) the server MAY do the same with an `escrow-admission` record and a wrap from the escrow (§12.3), except for an invitation as `admin`. Once it is an admin of the log (1.16, §13.4) it does it for every pending invitation with `member-key` records, and binds a member's new keys without asking anyone.
- **Key changes.** In every other case, and always in an end-to-end encrypted project, any other new key for a known person (an identity reset, keys a client has seen for someone else) needs an explicit confirmation by an admin who compared safety codes with that person out of band (since 1.2 the project safety code, §15.1). Only then does the client sign a `member-key` record (architecture §15, deviation 2).
- Clients SHOULD show every key change they replay, naming the admin who signed it.
- **Key changes do not rotate (note, 1.3; review finding R1-L3).** Only removals rotate the epoch (§12.5). After a `member-key` record replaces a member's keys, the old X25519 key still opens the stored wrap of the current epoch, so whoever holds the old keys (an identity is often reset because they were exposed: a lost trusted device) keeps reading what is written until the next rotation. An admin's client that confirms a key change SHOULD offer to rotate the epoch at once and say why; the format does not require it, since a person who starts over after a cleared browser exposed nothing. Any admin may append an `epoch` record at any time.

### 14.4 Limits

- The server runs the email sign-in, so it can present keys of its own for a pending invitation. Safety codes detect this; automatic wraps accept the risk for never-seen keys only. In an open project with an escrow signer (1.11) the server can also admit such keys itself, without an admin's client: the same risk, taken without an admin's browser, for the invitations admins signed only and never as an admin. It can read such a project anyway; what it gains is annotation signatures (§6.5) that verify as the invitee's, which a project safety code compared with the member detects as for any admission.
- In an open project whose log has the server as an admin (1.16), the server can also add anyone in any role, replace any member's keys, change roles, remove members, publish settings, register processors and start exports, and so write an annotation that verifies as any member's: signatures there say that the server states who wrote something. It could read everything before. A person who controls a member's mailbox can start over (§10), and the reference server binds the new keys at once: the mailbox is enough. For a member who is an admin it waits until another admin or a superadmin says that it was them. A project that needs proof against its server, or a second factor against a taken mailbox, is an end-to-end encrypted one, where none of this is possible: replay refuses every such record.
- In an open project (1.14) the server can start a job of any registered processor on any target, granting its inputs: it holds the keys anyway, so this exposes nothing it could not read, and the processor still refuses a job of a processor the log does not register, or one a removed processor would run. Its jobs are told apart by their signer, the project.
- In an open project (1.11) a removal need not rotate, so a removed member's key keeps verifying annotations of the epoch current at the removal (§6.5), and the removed member keeps the key of that epoch: the server decides whether it accepts their later writes, as it decides who reads the project.
- In an open project (1.15) the server can take the history back to any earlier point, which undoes the removals, role changes and key changes after it. It holds the project's key and admits its members already; a client no longer tells a restore from that.
- A new member trusts the log on first contact, so the server could show them a forged project with admins of its own, or a forged history that admits the real admins with their real keys. Comparing a project safety code (§15.1) with a known admin detects either, as it does the reverse; comparing identity safety codes detects only the first (G2-H1). Until the member compares one, the first contact is unchecked.
- An admin can sign anything the log allows, including removing other admins.
- The server can withhold the newest records. A client cannot detect that alone, but it never accepts a history that rewrites what it has already replayed.
- Since 1.4 the email code alone signs a person in, and a signed-in person can start over with a new identity (§10), so whoever controls the mailbox (or the server, which runs the email sign-in) can give an account new keys at any time. They open nothing until an admin confirms the key change (§14.3) after comparing a safety code with the person out of band: the safety code is the second factor against an email takeover, and an admin who confirms without comparing it gives the project key to whoever holds the mailbox. The reference server also tells the account's other sessions and its email address whenever its keys are replaced.
- An identity reset (§10, §11.5) gives the account a new identity, which opens none of the trust entries the old one sealed (§10.1): every project is a first contact again for that account, with the same limits as a new member's until it compares a project safety code (review finding G2-L6).
- Processors keep no per-row revision state between jobs (the reference SDK persists only its trust pin), so each job is a first sight of every row's metadata revision: the server can serve them an older revision whose binding still holds (§4.1; G2-L6).
- `invitation` records carry the invitee's email, so everyone who reads the log (every member and every processor) sees the email of every invitee. Version 1.1 keeps this (decided with version 1.1): a salted hash would still be open to a dictionary search by anyone who holds the log, the server knows the emails anyway, and records already signed cannot be rewritten.

## 15. Safety codes

A safety code lets two people check, out of band, that they see the same public identities for each other.

```
A, B = x25519 ‖ ed25519 of each party (64 bytes), ordered so that A ≤ B bytewise
d    = H("YGG1 safety-code" ‖ A ‖ B)
code = six groups of five decimal digits: group i is u40be(d[5i .. 5i+5]) mod 100000, zero-padded
```

Groups are joined by single spaces, for example `01234 56789 …`. Both parties compute the same 30 digits (about 99.7 bits), whichever side computes them. A matching code means both see the same two pairs of keys; any other key changes the code. It says nothing about any project's history.

### 15.1 Project safety codes (1.2)

Within a project, two members compare a code that also binds the project's log root (§14.1), as each side's client replayed it:

```
d    = H("YGG1 project-safety-code" ‖ root ‖ A ‖ B)
code = as in §15, from d
```

`A` and `B` are ordered as in §15, and `root` is 32 bytes (`invalid-argument` otherwise). A matching code means both see the same two pairs of keys **and** the same genesis record, so the same project: a forged history of the project has another root, whatever keys it lists, so its code differs (G2-H1). It does not mean that both replayed the same records since: a history of the same root that ends early or branches off gives the same code (1.3, R1-M1), which is why §14.2 never clears such an alert with a code. Clients MUST use the project safety code to check a root (§14.2) and SHOULD use it for every comparison made within a project, key changes (§14.3) included. The identity code of §15 remains for comparisons outside any project.

## 16. Test vectors (part 2)

Like the part 1 vectors (§9), these are generated by `packages/crypto/scripts/gen-key-vectors.ts`. The TypeScript implementation checks all of them. The Python SDK checks `keys-epochs.json`, `keys-log.json`, `keys-log-escrow.json` and `keys-log-server.json`, which cover what a processor does, and `keys-bundle-updates.json`, which the server verifies with it; it implements neither the bundles themselves nor safety codes (processors compare none, §14.2).

- **`keys-bundles.json`:** a user ID, the identity secret and public keys, the bundle key, nonce and `bundle`, and one slot of each kind with its secret (the raw `deviceKey` or, since 1.13, the `password` with its `salt` and Argon2id output `stretched`; the password contains a ligature that NFKC changes), the derived `slotKey` where there is one, the `nonce` or `iv`, and `wrapped`. `negative[]` unlocks slot `slot` with overrides (`deviceKey`, `password`, `wrapped`, `slotId`, `bundle`, `userId`, `publicKeys`) and expects `error`. Since 1.4 it has no recovery slot, since 1.17 no passkey slot (`keys-bundle-updates.json` keeps a stored one). Since 1.13 the update of `keys-bundle-updates.json` also adds the password slot.
- **`keys-device-approval.json` (1.4):** the approval of §11.6 for the bundle key of `keys-bundles.json`: `userId`, `requestId`, the new device's `privateKey` and `publicKey`, the `commitment`, the trusted device's `nonce`, the verification `code`, and `sealed` (fixed ephemeral key `ephemeralIkm`, as in `hpke.json`); `codes[]` the code another key or nonce gives; `negative[]` opens `sealed` with another request, recipient or bytes and expects `error`. Python checks the commitment and the HPKE part.
- **`keys-epochs.json`:** a project ID, three epochs with their key pairs, `secret` and an object key derived from it, a recipient key pair, and the recipient's `wrap` of epoch 3 with its chain. HPKE ephemeral keys are fixed through `ephemeralIkm`, as in `hpke.json`. `negative[]` overrides `wrap`, `recipientPrivateKey`, `projectId` or `epochPublicKeys` (epoch → public key) and expects `error`.
- **`keys-log.json`:** a project log of 19 records exercising every record type (since 1.14 a `pipeline` record last): `entries[]` with `record`, `signature`, `hash` and the decoded `fields` (bytes in hex, IDs as strings, an empty `id?` as `null`), and the `state` they replay to (the log state of §14.1; since 1.3 with `formerMembers` and the removed processor's `removedEpoch`, since 1.7 with `retiredKeys`, since 1.10 with `escrow`, since 1.11 with `escrowSigner`, since 1.14 with `pipeline`, since 1.15 with `formerAdmins`: alice's key and bob's old one, both until epoch 2 and manifest version 2). `negative[]` replays the first `prefix` entries and then `extra` (as a second batch when `incremental`, whose failure MUST leave the first state unchanged), optionally against a pinned `root`, and expects `error`; since 1.3 it includes an invitation, a member and a processor whose ID the log already used for another kind (R1-M2).
- **`keys-log-escrow.json` (1.10):** the log of an open project: a `genesis`, an `escrow` record naming `escrowKey`, epochs 1 and 2, since 1.11 an `escrow-signer` record naming `escrowSigner`, bob's `escrow-admission` and carol's and dave's (as admin) pending invitations, and the `state` they replay to (with `escrow` and `escrowSigner`). `negative[]` as in `keys-log.json`: an `escrow` record after the first epoch, a second one, and one signed by someone who is not an admin; since 1.11 an `escrow-signer` in a log without `escrow`, a second one, one signed by someone who is not an admin, an `escrow-admission` before any escrow signer, one naming an admin as signer, one signed by another key (`authentication-failed`), one of someone already a member, one of an invitee as admin, and one without a pending invitation. Since 1.14, `serverJob`: a job statement whose signer is the project, signed by the escrow signer, with what the lease says (`expected`); it verifies, while the same statement signed by an admin's key fails (`authentication-failed`) and one over `keys-log.json`'s log, which has no escrow signer, is `rejected`.
- **`keys-log-server.json` (1.16):** logs of open projects in which the server is an admin (§13.4), each with its `entries` and the `state` they replay to: `joined`, where an admin made it one and it then admits an admin, changes a member's keys, rotates, removes both human admins and promotes a member; and `founded`, which it started. Each of `negative` is a whole `log` that is `rejected`: the server in, or signing in, an end-to-end encrypted log, founding a log without an `escrow` record, without an escrow signer, with other keys, or signing before it is an admin.
- **`keys-bundle-updates.json`:** a user ID, the signer's identity (`signerSecret` and public keys), the stored keys `previous` and the new keys `next` (each with `x25519`, `ed25519`, `bundle` and `slots[]` of `kind`, `id`, `wrapped` and `credentialId` or `null`, listed in an order other than the canonical one), their `encoding` and `digest`, the `message` and the `signature`. `negative[]` verifies an update with overrides (`signerPublicKey`, `previous`, `next`, `userId`, `signature`) and expects `error`; `invalid[]` lists keys whose encoding MUST fail with `invalid-argument`.
- **`keys-safety-codes.json`:** pairs of public identities `a`, `b` and their `code`, which is the same in both orders; since 1.2, `project[]` with a log `root` too (that of `keys-log.json`, or another one for a forged history of the same people) and the project safety `code` (§15.1).
