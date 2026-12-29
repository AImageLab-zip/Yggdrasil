# Code map

Where each part of YGG1 and of the key handling lives. YGG1 is implemented once per language (`CLAUDE.md`): **TypeScript** in `packages/crypto` (`@yggdrasil/crypto`, used by the web app, the seed script and the E2E helpers) and **Python** in `sdk/python-processor/src/yggdrasil_processor/crypto.py` (used by processors and, for replaying the signed log, by the API). Nothing else implements a primitive.

## Libraries

| Primitive | TypeScript | Python |
| --- | --- | --- |
| XChaCha20-Poly1305, X25519, Ed25519, keyed BLAKE2b | libsodium.js (`libsodium-wrappers`, `src/sodium.ts`) | PyNaCl |
| HPKE (RFC 9180) | `@hpke/core`, `@hpke/dhkem-x25519`, `@hpke/chacha20poly1305` | pyca `cryptography` ≥ 47 |
| HKDF-SHA256, SHA-256 | WebCrypto (`src/bytes.ts`) | pyca `cryptography`, `hashlib` |
| AES-256-GCM (device slots, index cache) | WebCrypto (`src/device.ts`) | not used |

HMAC-SHA256 for the parameters hash (§4.2): `@noble/hashes` in TypeScript (`src/parameters.ts`, which also takes SHA-256 from it in `src/bound.ts`), `hmac` and `hashlib` in Python.

Pinned versions: `pnpm-workspace.yaml` (`catalog:`) with `pnpm-lock.yaml`, and `uv.lock`.

## The format, part by part

| YGG1 | TypeScript (`packages/crypto/src/`) | Python (`yggdrasil_processor/crypto.py`) |
| --- | --- | --- |
| §2 object keys | `keys.ts`: `deriveObjectKey`, `randomObjectKey` | `derive_object_key`, `random_object_key` |
| §3 asset container | `asset.ts`: `buildHeader`, `parseAssetHeader`, `sealChunk`, `decryptChunk`, `encryptAsset`, `decryptAsset`, `chunkSpan`, `chunksForRange`, `containerDigest` | `AssetHeader`, `parse_asset_header`, `encrypt_asset`, `decrypt_asset`, `decrypt_chunk`, `AssetDecryptor` (streaming), `decrypt_asset_stream` |
| §4 small objects (version 1) | `small.ts`: `aadFor`, `sealSmallObject`, `openSmallObject` (refuse the context-bound types since YGG1 1.1) | `seal_small_object`, `open_small_object` (same) |
| §4.1 context-bound small objects (1.1; 1.2 job and export parameters, §4.2, §4.3) | `bound.ts`: `BoundContext` (`bound-job-parameters` with `jobId`, `bound-export-parameters` with `exportId` and `destination`), `encodeBoundContext`, `boundAad`, `sealBoundObject`, `openBoundObject` (`minRevision`), `BOUND_TYPES` | `BoundContext` (`job_parameters`, `export_parameters`), `encode_bound_context`, `bound_aad`, `seal_bound_object`, `open_bound_object` (`min_revision`), `BOUND_TYPES` |
| §4.2 job parameters (1.1) | `parameters.ts`: `parametersHash`, `NO_PARAMETERS_HASH` | `parameters_hash`, `NO_PARAMETERS_HASH` |
| §2.3 key modes, §6.2 output signatures (1.1; version 2 with a statement hash and the removal check, 1.3) | `output.ts`: `checkKeyMode`, `outputMessage`, `signOutput`, `verifyOutputSignature`, `verifyOutput`, `checkNotAfterRemoval` | `check_key_mode`, `Output` (`statement_hash`), `output_message`, `sign_output`, `verify_output_signature`, `verify_output`, `check_not_after_removal` |
| §6.3 signed export and job statements (1.3) | `statement.ts`: `encodeExportStatement`, `decodeExportStatement`, `signExportStatement`, `verifyExportStatement`, `encodeJobStatement`, `decodeJobStatement`, `signJobStatement`, `verifyJobStatement`, `grantsDigest`, `statementParameters`, `statementHash` | `encode_export_statement`, `decode_export_statement`, `sign_export_statement`, `verify_export_statement`, the `job` equivalents, `grants_digest`, `statement_parameters`, `statement_hash` |
| §6 HPKE | `hpke.ts`: `hpkeInfo`, `keyId`, `sealKey`, `openKey`; bound purposes with `SealContext.root` (1.1, `BOUND_PURPOSES`), the export grant with `SealContext.exportId` too (1.2, `EXPORT_PURPOSES`) | `hpke_info`, `key_id`, `seal_key`, `open_key`, all with `root=` (1.1) and `export_id=` (1.2) |
| §7 object IDs | `uuid.ts`: `uuidv7`, `isUuidv7` | `uuid7` |
| §10 identity, local stores | `identity.ts`: `generateIdentity`, `trustStoreKey`, `draftStoreKey`, `sign`, `verifySignature` | not used (processors keep no identity bundle) |
| §11 key bundles | `bundle.ts`: `createKeyBundle`, `wrapSlot`, `slotKey`, `unlockBundle`, `addSlot`, `removeSlot`; `device.ts`; §11.5 bundle updates in `bundleUpdate.ts` (`signBundleUpdate`, `verifyBundleUpdate`) | §11.5 only: `verify_bundle_update` (the server checks bundle changes) |
| §11.6 device approval (1.4) | `approval.ts`: `approvalCommitment`, `checkApprovalCommitment`, `approvalCode`, `sealApproval`, `openApproval`; `bundle.ts`: `openBundle` | none (the vectors' commitment and HPKE part are checked in `tests/test_crypto_keys.py`) |
| §12 epochs and chain | `epoch.ts`: `createProjectEpoch`, `epochSecret`, `wrapEpochKeyFor`, `wrapEpochKeyForProcessor` (1.1, bound), `sealChainEntry`, `rotateEpoch`, `openEpochChain` (`root`) | `epoch_secret`, `open_epoch_chain` (`root=`) |
| §13 signed records | `record.ts`: `encodeRecord`, `decodeRecord`, `signRecord`, `recordHash` | `encode_record`, `decode_record`, `record_hash`, `verify_record` |
| §14 the signed log | `log.ts`: `replayLog` (anchors `root`, `anchorSigner`, 1.1), `adminSet`, `verifyEpochRecord` | `replay_log` (`root=`, `anchor_signer=`), `verify_epoch_record` |
| §15 safety codes | `identity.ts`: `safetyCode`; `projectSafetyCode` (§15.1, 1.2) | not used |

## In the browser (`apps/web/src/crypto/`)

| File | Role |
| --- | --- |
| `worker.ts`, `service.ts` | The crypto worker: the only holder of private keys. `service.ts` is its whole RPC surface; every key operation sits behind `requireUnlocked()`. It makes each upload's container header and re-seals a range of it only from the plaintext whose chunk hashes it kept (`sealAsset`, `encryptChunks`; G2-L1), and checks a served manifest's exact text against the log's latest `manifest` record (`checkManifest`, G2-M7). It signs export statements with the parameters (`sealExportParameters`) and job statements (`signJobStatement`; YGG1 1.3, R1-H1, R1-M3); grants a processor's `sealed` output only once it verified that output's signature for that ID, epoch and sealed key (`checkGrantable`, `verifyOutputs`; R1-L7); keeps a per-session floor of annotation revisions (`annotationFloors`, R1-L9); never clears a rollback or fork of the pinned root with a code (`reset-rollback`, R1-M1); admits keys automatically only for a person it has seen under no account or signed invitation email (`review`, `noteSeenKeys`; R1-L5), and refuses a candidate whose ID the log uses for another kind (R1-M2); and offers the rotation after a key change (`rotateProjectKey`, R1-L3). |
| `keys.ts` | The page's side: starts the worker, reads and saves the key bundle (`PUT /v1/me/keys` with `previous`, compare-and-swap; `POST /v1/me/keys/start-over` for a new identity), locks across tabs. |
| `../keys/approval.ts`, `../keys/AskApproval.tsx`, `../keys/ApproveDevice.tsx` | Device approval (YGG1 §11.6): the API calls of both devices; the worker (`askApproval`, `revealApproval`, `finishApproval` on the new device; `answerApproval`, `checkApproval`, `approve` on the trusted one) holds the ephemeral key, draws the nonce and checks the commitment. |
| `deviceKeys.ts` | Device keys in IndexedDB `ygg-keys`, opened only by the worker. |
| `trust.ts` | The trust store (YGG1 §10.1): pinned roots and heads, log alerts, member keys seen, each kind under its own key (`project:<id>`, `seen-keys`; R1-I2). Entries name the identity that sealed them; one of this identity that does not open raises the `unreadable` alert (L18). Project safety codes over the pinned root (§15.1) are computed in `service.ts` (`safetyCodeWith`, used by `reviewKey`, `resetTrust` and `memberSafetyCode`; G2-H1). |
| `drafts.ts`, `annotationDrafts.ts`, `indexCache.ts`, `labelmapDrafts.ts` | Encrypted local stores (§10.2–§10.5); the draft store keeps each kind apart (`DRAFT_KINDS`, R1-L11). |
| `data.ts` | Opening rows (version 2, bound to the parent the reader listed them under and the highest revision seen; `checkKeyMode`) and annotations (bound to target and task), verifying processors' outputs against the log (`outputVerifier`), opening asset chunks, sealing uploads and metadata. |
| `processors.ts` | Processor registrations, full-project wraps (`bound-epoch-key`), per-job key grants (`bound-object-key-grant`) and export grants (`export-key-grant`, `grantExportKeys` in `service.ts`, export workers only), job and export parameters under derived keys, bound to the job or to the export and its destination (YGG1 1.2), and their HMAC (`sealParameters`, `openParameters`), signed job logs bound to their job. |
| `keyChanges.ts` | Key changes replayed from the log, each read against the state before it (R1-M2); `pendingRotation`, which stops sealing while a removal waits for its rotation (§12.5, G2-I2); `keysSeenIn`, the keys seen by account and signed invitation email (R1-L5). |
| `../processors/descriptor.ts`, `../processors/inputs.ts`, `../export/inputs.ts` | The registration checks before signing and the served-descriptor check; the verified grant scope of a job (`jobInputs`) and of an export, under the IDs the client asked for (G2-M1, G2-M2), on targets of the signed descriptor's level and modalities (R1-M4), with processors' outputs checked before they are granted (`checkOutputs` in `../data/assets.ts`, R1-L7) and annotation types matched to the verified manifest (`verifiedTaskTypes` in `../projects/published.ts`, R1-L8); who runs an export worker follows its signed descriptor hash (`operatorRuns`, `BUNDLED_DESCRIPTORS` in `../export/api.ts`, R1-L1). |
| `../data/verify.ts` | Rows the server returns are checked against the ID asked for (`checkId`, `fetchRow`) and opened under the parent the reader listed them under, never the server's parent column (`underParent`; G2-M1 to G2-M3, G2-L2). |
| `../data/projectIndex.ts`, `../data/sync.ts` | The per-device revision floor (`minRevision`): the highest metadata revision verified per row, kept across tombstones, `sync-expired` and 404s (G2-M4), and in the sealed index cache on a trusted device. |
| `../projects/members.ts` | Admin operations driven from the page: reads the log into the worker, then asks it to sign, wrap, rotate. |
| `../data/assets.ts`, `../upload/` | Fetching and uploading ciphertext; plaintext only as transferred ArrayBuffers. |
| `apps/web/scripts/sri.ts` | Subresource Integrity and the import map of every built script (arch §17). |

Tests: `apps/web/src/crypto/*.test.ts` (worker operations, members, processors, setup), the E2E suite (`apps/web/e2e/`; `viewer.ts` instruments Blob, File and object-URL creation and CSP violations, and specs assert none happen).

## On the server (`apps/api/src/ygg_api/`)

The server never decrypts. What it checks:

| Module | Checks |
| --- | --- |
| `data/rows.py` | `EncMeta.store`: members never write `sealed` metadata (422 `invalid-key-mode`); metadata revisions advance by one (409 `stale-revision`). |
| `projects/log.py` | Appends signed records with compare-and-swap on the head after replaying them with `yggdrasil_processor.crypto.replay_log` (defence in depth; clients verify themselves). |
| `projects/epochs.py` | Epoch records with their chain entry and wraps in one transaction; refuses writes under a stale epoch (`check_current`). |
| `projects/members.py` | Invitations, admissions (a `member-key` record plus the wrap), removals (a `removal` record plus the rotation). |
| `auth/keys.py` | Stores the bundle and slots as opaque bytes; the identity is set once; every later change is signed by the identity (`verify_bundle_update`, YGG1 §11.5) and compare-and-swap (`previous`). The five keys each change replaced are kept for `ygg-admin restore-keys` (`admin.py`), which makes a signature from the restored keys valid again (YGG1 §11.5, G2-I4). |
| `auth/approvals.py`, `auth/notices.py` | Device approvals (YGG1 §11.6): relays each step once, in order, between the account's sessions (the new device's session reveals, another sends the nonce and the sealed key); starting over (`keys.py`, `start_over`) and resets queue the keys-replaced email. |
| `projects/authz.py` | Every project route: one permission against role, flags, status and site (`require`, `allowed`). Swept by `tests/test_authz_sweep.py`. |
| `auth/otp.py`, `auth/sessions.py`, `auth/second_step.py` | Email codes (HMAC with a pepper, rate-limited), sessions (hashed tokens, rotating refresh), the admins' second step, which signs in too or is passed in an open session (TOTP, its secret encrypted under the pepper; recovery codes, hashed). |
| `exports/` | Export creation requires the admin's signed statement for the export (`invalid-statement`, R1-H1) and sends it in leases; links store the token's and code's hashes and redirect to presigned GETs living `YGG_EXPORT_DOWNLOAD_URL_TTL_SECONDS` (5 minutes by default, R1-L12; `links.py`); the sweep deletes ended exports' archives and reconciles `exports/` by project and export ID (`sweep.py`, R1-L10). |
| `origin.py`, `hardening.py` | The `Origin` check for unsafe methods; request size limit and response headers. |
| `processors/` | Registration against the signed `processor` record and the descriptor's exact bytes (`descriptorBytes`), job creation with the caller's signed job statement (`invalid-statement`, R1-M3), sent in leases with each input's writer (`writtenBy`), per-job grants covering exactly a job's inputs, leases, sealed outputs under the current epoch that must carry an output signature (stored, not verified: clients verify), one `job.cancel` audit event per job a revocation cancels. |

## In processors (`sdk/python-processor/src/yggdrasil_processor/`)

| File | Role |
| --- | --- |
| `crypto.py` | YGG1 (above). |
| `trust.py` | Replays from seq 1 against the trust anchor (`--root` / `YGG_PROCESSOR_ROOT`; TOFU only with `--tofu`), pins the root and the furthest head, checks its own `processor` record (keys, entry, access, descriptor SHA-256), and uses a manifest version only when the SHA-256 of its exact served text is the log's `manifest` record (`check_manifest`, G2-M6). Keeps no revision floor for rows (G2-L6). |
| `keys.py` | The processor's key file (`ygg-processor keygen`). |
| `export/worker.py`, `export/sinks.py` | The export worker: verifies the admin's export statement against its replayed log before it opens any key and fails an export without one (`check_statement`, 1.3, R1-H1); opens only `export-key-grant` grants for the lease's export ID and `bound-export-parameters` for its export ID and destination (1.2, G2-H2), the parameters only as the statement names them; signs its notes version 2; deletes what it wrote of a failed or cancelled export and confirms the server's purges (G2-L4); writes `worker`-destination parts readable by its own user only (`DirectorySink`, 0700/0600, R1-I1). |
| `runner.py`, `job.py` | Verifies the member's job statement against the replayed log before it opens any key (`check_statement`, 1.3, R1-M3); applies the key modes by writer to every input kind and checks another processor's `sealed` input by its signature (`check_written_by`); opens a granted input key only under per-job access and an epoch key only under full-project access (`object_key`, R2-M1); opens grants under the verified root, the job's parameters only as `bound-job-parameters` of the lease's job (1.2), member inputs as version 2 bound to the lease's parents (with `check_key_mode`), decrypts granted inputs (streaming assets into a per-job directory deleted with the job), seals outputs to the epoch key from the verified log as version 2 objects signed with the processor's key (output signatures version 2, binding the statement), and states `parametersHash` as the HMAC of §4.2. |

## De-identification (`packages/deid`)

Not cryptography, but part of what the review may want to see: DICOM PS3.15 Annex E Basic Profile rules generated from a pinned edition of the standard, UID replacement by `2.25.` + HMAC-SHA256 under the project's `deid-uid` secret, a per-patient date shift derived from the same secret (arch §3), and metadata stripping for NIfTI, NRRD, PNG and JPEG.
