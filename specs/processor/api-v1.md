# Processor HTTP API v1

Status: v1, frozen at gate G1 (`specs-v1.0.0`); interactive sessions (§6) since 1.10.0 (sharing a processor since 1.73.0); claims (§4.1) since 1.50.0 (watching since 1.74.0). Payload schemas: [`api/`](api), `$id` `urn:ygg:schema:processor:api:<payload>:1`. Implemented by the server (`ygg_api.processors`) and by the Python SDK (`sdk/python-processor`).

A processor is an annotator that runs outside the platform (spec §10). It pulls work over HTTPS, so it needs no inbound ports. It never sees plaintext it was not granted, and it encrypts everything it writes. The key words MUST, SHOULD and MAY are used as in RFC 2119.

## 1. Conventions

- **Base path:** `/v1`. Bodies are `application/json` and validate against the named schema.
- **Errors** are RFC 9457 `application/problem+json`, with `type` URNs `urn:ygg:problem:<slug>`. The API foundation defines the generic ones (validation 422, not found 404, and so on). This API adds:

  | `type` | Status | Meaning |
  | --- | --- | --- |
  | `urn:ygg:problem:invalid-token` | 401 | Missing, unknown, rotated or revoked token |
  | `urn:ygg:problem:forbidden` | 403 | The token does not belong to the processor in the path, or the caller lacks the permission |
  | `urn:ygg:problem:lease-lost` | 409 | The lease expired, the job was requeued or cancelled, or the lease ID is stale |
  | `urn:ygg:problem:epoch-mismatch` | 409 | Something was sealed to an epoch that is no longer current; refresh the context and re-seal |
  | `urn:ygg:problem:upload-incomplete` | 409 | Results reference an asset that is not uploaded and completed, or whose size differs |
  | `urn:ygg:problem:checksum-mismatch` | 409 | On `uploads:complete`, a stored object's SHA-256 differs from the one requested; the object is deleted, so request the slot again and upload it again |
  | `urn:ygg:problem:invalid-output` | 422 | A result's task is not among the lease's outputs, its type differs from the task's, or its target is outside the job |
  | `urn:ygg:problem:quota-exceeded` | 409 | The project's storage quota would be exceeded |
  | `urn:ygg:problem:invalid-claim` | 401 | A claim (§4.1) that does not verify, names another server, is too far from the server's clock or not later than the key's last accepted claim |
  | `urn:ygg:problem:not-a-processor` | 403 (claim), 422 (job creation) | An export worker's token on `jobs:claim`, or a job for an export worker |

- **Processor authentication.** Processor endpoints take `Authorization: Bearer <token>`. A token is scoped to one project and one processor, stored hashed, and rotatable and revocable at once.
- **IDs** are UUIDv7. A processor generates the IDs of the objects it writes, because they are bound into the ciphertext.
- **Export workers** (`specs/export/api-v1.md`) are registrations of another kind with the same `processor` record: they share `GET /context` and `GET /log`, never receive jobs, and processors never receive exports.

## 2. Keys and encryption

Formats are defined in `specs/ygg1`.

1. **Keys.** The operator generates an X25519 and an Ed25519 keypair (`ygg-processor keygen`). The public keys go into the admin-signed registration.
2. **Pinning.** The processor is configured with a trust anchor obtained out of band (the project's log root, or an admin's Ed25519 key; specs/ygg1 §14.2, YGG1 1.1) and refuses a log that does not match it; trust on first use needs the operator's explicit opt-in. It pins the root, follows later admin changes through the signed log (`GET …/log`), and verifies the current epoch record against them before sealing anything.
3. **Inputs.** Each input object has a `key` (`KeyAccess`):
   - `{ epoch, grant }`: per-job access. The triggering client HPKE-sealed the object key to the processor's X25519 key, since YGG1 1.1 with purpose `bound-object-key-grant`, bound to the project's log root (specs/ygg1 §6.1).
   - `{ epoch, mode: "derived" }`: full-project access. Derive the key from the epoch secret, opened through the wrap chain in the context (the wrap's purpose is `bound-epoch-key` since YGG1 1.1).
   - `{ epoch, mode: "sealed", sealedKey }`: full-project access. Open `sealedKey` with the epoch private key.
4. **Parameters** are UTF-8 JSON that MUST validate against the descriptor's `parameters` schema. The triggering client encrypts them as a `GrantedPayload` (`common/v1`): since YGG1 1.2 a context-bound small object of type `bound-job-parameters`, bound to the project and the job's ID, which the client chooses and sends as the job-create request's `id` (specs/ygg1 §4.2; a version 1 `job-parameters` object before, bound to nothing but its own ID), under its object key, and that key HPKE-sealed to the processor's X25519 key with purpose `bound-object-key-grant` (`object-key-grant` before YGG1 1.1). Since YGG1 1.1 a member's client derives the key from the epoch secret and the payload's ID (specs/ygg1 §4.2), so every member can open the parameters; before, it was random. `parametersHash` is `HMAC-SHA256(K, "YGG1 parameters-hash" ‖ plaintext)` in lowercase hex, under that key `K` and over the exact plaintext bytes (YGG1 1.1, review finding L20: the server stores it in plaintext, so a plain hash would let it try likely parameters); a job without parameters states the SHA-256 of the empty string. Members' clients compare the hashes a job's results state with the HMAC of the job's parameters; a plain SHA-256, as processors stated before 1.1, does not match. A processor opens the parameters with the job ID of its lease and MUST refuse a job whose parameters do not open as `bound-job-parameters` (G2-L3: otherwise the server could attach one job's parameters to another).
5. **Statement** (since 1.4.0, YGG1 1.3 §6.3; review finding R1-M3). Grants and bound parameters say which job a key belongs to, never who asked: anyone can seal a key to the processor's public key. The triggering member therefore signs a job statement (the job's ID, the processor's registration ID, the targets, the parameters' ID, epoch and the SHA-256 of their `ciphertext`, and for per-job access the count and digest of the grants), sent as the job-create request's `statement` and in every lease (`statement`, a `SignedStatement` of `common/v1`). The reference server requires it and checks that it is the caller's, a member's of the log, and names the request (422 `invalid-statement`). Before it opens any key, a processor MUST verify it against the log it replayed (a member's signature; the lease's job, its own registration, the lease's targets, parameters and grants, computed from the objects whose key is a grant) and MUST refuse a job without one. A job whose inputs changed after it was queued (an input deleted) no longer matches its statement and fails; it is triggered again. Since 1.63.0 (YGG1 1.14) the server starts the automatic jobs of an open project itself: their statement's signer is the project ID, signed by the log's escrow signer, which a processor accepts only when its replayed log has an `escrow-signer` record.
6. **Outputs.** Everything a processor writes uses key mode `sealed`: a fresh random key per object, HPKE-sealed to the current epoch's public key. That covers assets (YGG1 container) and, since 1.28.0, derived series' and their assets' metadata, and annotation payloads, log lines and error details (YGG1 small objects; context-bound version 2 since YGG1 1.1, specs/ygg1 §4.1). Annotation payloads validate against `urn:ygg:schema:annotation:payload:1`; log lines and error details against `…:job-log-entry:1`. Since YGG1 1.1 the processor signs every output with its Ed25519 key (specs/ygg1 §6.2) and sends the signature with it: `signature` in an upload slot request and in each `SealedPayload`. The schemas keep the field optional so that 1.0 documents stay valid; the server refuses a write without one (422) and members' clients reject an unsigned output. Since 1.4.0 (YGG1 1.3) the signature is version 2, binding the SHA-256 of the job's statement; the server stores that hash with each result revision and derived asset (`statementHash` in the members' API) from the job, and members' clients verify with it.
7. **Processors' outputs as inputs** (since 1.4.0). A lease lists another processor's output (a derived asset, a processor's annotation revision; since 1.28.0 a derived series, with `derivedFrom`, and its assets, whose `writtenBy` adds `metaSignature`) with `writtenBy`: the writing registration, its output signature and, for version 2, the statement hash. With full-project access a processor MUST verify it (YGG1 §2.3, §6.2) before it uses a `sealed` key, and MUST apply the key modes of §2.3 to every input: a member-written patient, study, series, source asset (one with `meta`) or annotation (its envelope's actor a user) under a `sealed` key is refused. **Since 1.27.0 under a grant too:** when the input's key is a grant (per-job access, and every input of an export), `writtenBy` repeats the `sealedKey` the writer signed, which the grant replaces; the processor or export worker MUST verify the signature over it before it uses the input (an asset whose container header says `sealed`, an annotation whose envelope names a processor) and refuse one without `writtenBy` or its `sealedKey`, then open the signed content with the granted key (YGG1 §6.3, "Processors' outputs under a grant").
7a. **Members' annotations as inputs** (since 1.27.0). A member's annotation revision (its envelope's actor a user) carries `signedBy` (since 1.24.0); a processor MUST verify it against its replayed log and compare the signer with the revision's writer (YGG1 §6.5), as export workers do, and refuse a member's revision without one.
7c. **Label mappings** (since 1.63.0). A pipeline step's output binding may map the label IDs the processor writes onto its task's (`labels`: null leaves one out, several may map to one), and an input binding the task's label IDs onto those the processor reads. The processor writes and reads under the mapping its verified step gives; the reference SDK applies it, so the processor's code keeps its own label IDs. Since 1.64.0 a lease names the `pipelineVersion` its `outputs` come from: a processor whose verified context has another version reloads the context first, and a lease binding an output otherwise than its verified step (another task or modality entry, or an output the step does not bind) fails the job before anything is written, so the server cannot point a signed mapping at another task. The mapping covers every label a result names: a mask's segments (values merged or erased as the mapping requires), a shape's `label`, and the `label` of each item of a temporal or signal body's `intervals`, `events`, `tags` or `markers`; a shape whose label is mapped to null, or a body whose every item is, is not written.
7b. **Inputs bound to tasks** (since 1.34.0, stacked processors). A required annotation of the descriptor with an `id` reads only the annotations of the task the pipeline step's (before 1.63.0, the manifest entry's) `inputs` binds it to; one left unbound, or without an `id`, reads every task of its type. A processor that needs the binding reads it from the manifest its context verifies (its own entry), and the envelope's `task` says which task each input annotation answers. The SDK does both (`job.inputs(id)`).
8. **Epoch checks.** The server rejects outputs sealed to a non-current epoch (`epoch-mismatch`). The processor then reloads the context, verifies the new epoch record and seals again.

## 3. Job lifecycle

```
queued ──claim──▶ claimed ──heartbeat(running)──▶ running ──uploads / heartbeat(uploading)──▶ uploading
   ▲                 │                                │                                          │
   └── lease expiry ─┴────────────────────────────────┴──────────────────────────────────────────┘
complete: running | uploading → succeeded        fail: claimed | running | uploading → failed
cancel (member): any non-final state → cancelled  third lease expiry → expired
```

- A claim returns a **lease**. Every later call carries its `lease` ID, which fences out a processor whose lease was lost.
- Heartbeats renew the lease; send one every `heartbeatSeconds`. If the lease expires, the job returns to `queued`. After three expired leases it becomes `expired`.
- Final states: `succeeded`, `failed`, `expired` and `cancelled`.

## 4. Processor endpoints

All paths start with `/v1/processors/{processorId}`, where `processorId` is the server ID returned at registration.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /context` | — | 200 `context` |
| `GET /log?after={seq}` | — | 200 `signed-log` |
| `POST /jobs:claim` | `claim-request` | 200 `lease`, or 204 when no job arrived within `wait` seconds |
| `POST /jobs/{jobId}:heartbeat` | `heartbeat-request` | 200 `heartbeat-response` |
| `POST /jobs/{jobId}/logs` | `job-log-request` | 204 |
| `POST /jobs/{jobId}/uploads` | `upload-request` | 200 `upload-response` |
| `POST /jobs/{jobId}/uploads:complete` | `upload-complete-request` | 204 |
| `POST /jobs/{jobId}/series` | `series-request` | 200 `series-response` (since 1.28.0) |
| `POST /jobs/{jobId}/results` | `results-request` | 200 `results-response` |
| `POST /jobs/{jobId}:complete` | `complete-request` | 200 `job` |
| `POST /jobs/{jobId}:fail` | `fail-request` | 200 `job` |

- **Context.** Returns the registration, the current manifest (version, document and, since 1.3.0, its exact `text`), the current epoch with its signed record, and, for full-project access, the epoch key wrap and chain. Reload it when a lease names a newer manifest version or epoch, or (since 1.64.0) another `pipelineVersion`. A processor MUST check the manifest against the replayed log (review finding G2-M6): the version is the log's latest `manifest` record, the SHA-256 of `text`'s UTF-8 bytes is that record's `sha256`, and it acts on the document parsed from `text`, never on `document` alone; a context without `text`, or with another hash, is refused. A context older than the log (a version published between the two reads) is read again. Since 1.63.0 (YGG1 1.14) a project with a pipeline also returns `pipeline` (`version`, exact `text`): the processor checks it the same way against the log's latest `pipeline` record and reads its step, the one whose ID is its registration's entry ID, from it, label mappings included; before a project's first pipeline version its step is its manifest entry.
- **Claim.** A long poll that waits up to `wait` seconds (default 30, at most 60). Jobs are handed out oldest first, each to exactly one claimant. The lease lists:
  - the targets;
  - the output bindings as task refs;
  - the sealed parameters;
  - every object the job may read: patients, studies and series with their encrypted metadata (series also with their plaintext de-identification receipt, `deidReceipt`, since 1.2.0, and every entity with its plaintext `site` ID, also since 1.2.0), assets with presigned GET URLs (Range requests work), and annotations with their envelope and encrypted payload.
  - Encrypted metadata is a YGG1 1.1 small object bound to the project, the object's kind, its `parent` and its `metaRevision` (specs/ygg1 §4.1); members' payloads are bound to the envelope's target and task ref. A processor MUST open them with exactly these values and refuse the job when they do not verify: the server could otherwise move a row to another parent or re-target an annotation.
- **Heartbeat.** Renews the lease and may move the job to `running` or `uploading`. The response carries the job status: on `cancelled` the processor MUST stop.
- **Logs.** Encrypted progress and log lines. `seq` increases per job; a repeated `seq` is ignored, so retries are safe.
- **Uploads.**
  - Request slots for output assets, giving the target the asset belongs to (one of the job's targets, or an object inside one), ciphertext size, SHA-256, chunk size and sealed key. The quota is checked at this point.
  - Each slot is a single presigned `PUT` or a multipart upload (part URLs and part size). The first upload request moves the job to `uploading`.
  - The URLs store only the declared bytes. A `PUT` URL signs the container's length, `Content-Type` and SHA-256: send exactly the slot's `headers` (`Content-Type` and `x-amz-checksum-sha256`), or storage refuses the request. A part URL signs the part's length.
  - After uploading, call `uploads:complete`. The server checks sizes (HEAD) and the SHA-256, completes multipart uploads (ListParts) and checks the quota again. An object of another size (`size-mismatch`, 422) or SHA-256 (`checksum-mismatch`, 409) is deleted; request the slot again and upload it again.
- **Derived series** (since 1.28.0, spec §10). A processor whose descriptor has a `series` output creates new series next to their source series before uploading their assets:
  - It posts each series' ID, the output, the `source` series (one of the job's targets or a series inside one), its metadata (`SeriesMeta` with `derivedFrom` naming the source, the processor and the job; an `entity-meta` small object bound to the project, kind `series` and the source's study, revision 0) under a fresh key sealed to the epoch, and its output signature (type `entity-meta`, YGG1 1.8). The server takes the study, site, modality entry and plugin from the source and the lease's `outputs` binding (an output without one is `invalid-output`), and answers them.
  - It then uploads the series' assets with `target` the new series and, besides the container's signature, `meta` (its `AssetMeta`, an `entity-meta` object bound to the new series, under the asset's key) and `metaSignature`. Assets with `meta` are the series' content (role `source`); `meta` is accepted only for a series this job created under this lease.
  - A derived series stays pending, listed to no member, until `complete` under the lease that created it, which requires each of its series to have at least one complete asset and no pending one (`series-incomplete`, 409). Series of a lost lease or of a job that does not succeed are deleted later by the server.
  - Re-posting an identical series returns it; another series under a used ID is `id-taken` (409).
- **Results.** Annotations, each with a processor-generated ID, a task ref from the lease's `outputs`, type, target, `parametersHash`, the sealed payload, and the completed assets it references.
  - The server sets the provenance (processor ID and descriptor version, job ID, method, parameters hash), revision 1 and the status: `proposal`, or `accepted` when the task has `autoAccept`.
  - Every asset a result references MUST have been requested by this job for the result's target (`invalid-output` otherwise).
  - A mask of a video frame (a labelmap task on a video entry, whose masks are one per frame) names its zero-based `frame` (since 1.41.0), as its payload's `pixel` selector does: required on such tasks (`frame-required`), refused on others (`frame-unexpected`). The processor keeps one proposal per task, target and frame, so a propagation (a mask carried through the video) posts one result per frame.
  - Re-posting an identical annotation ID returns the stored envelope; a different body for an existing ID is a conflict.
- **Complete or fail.** Ends the job. `fail` MAY carry sealed error details. `complete` on a job that already succeeded returns it unchanged.

### 4.1 Claims (since 1.50.0)

A processor that holds no token can collect the tokens of its registrations itself, by proving that it holds the keys they name. This is how a processor an installation runs for its catalog joins projects: their admins' browsers register it when they publish a manifest that adds the catalog entry, and nobody carries a token to its machine.

| Method and path | Request | Response |
| --- | --- | --- |
| `POST /v1/processors/claims` | `claim-registrations-request` | 200 `claim-registrations-response`, or 401 `urn:ygg:problem:invalid-claim` |

- **No token.** The request carries no `Authorization` header; the claim is its credential. It is a YGG1 processor claim (specs/ygg1 §6.6): the server's origin as the processor addresses it, both its public keys and the time in milliseconds, signed with its Ed25519 key.
- **Checks.** The server refuses (`invalid-claim`) a claim that does not verify under the key it names, names another origin than the web app's, is more than five minutes from the server's clock, or is not later than the last claim it accepted for that key. A processor therefore claims with a fresh time each time and never sends a claim twice.
- **Tokens.** The response lists, for each active registration whose `processor` record names both keys and that `known` does not list, its ID, its project and a new token; the token before it stops working at once, as on rotation. `active` lists every active registration of the keys, so the processor drops a known one that is missing (revoked). A processor keeps its tokens and lists them in `known`, so that a claim rotates only the tokens it does not hold.
- **Trust.** A claim proves the processor's keys to the server, not the server to the processor. A registration collected this way comes with no root (§2, Pinning): the processor trusts that project's log on first use, pins it, and refuses any later log that does not extend it. Grants made for the real project open only under its real root (specs/ygg1 §6.1).

- **Watching** (since 1.74.0). With `watch: true` the claim only asks how much work waits: `registrations` is empty, no token is made or rotated (a worker that runs meanwhile keeps its own), and `waiting` counts, over all the active registrations of the keys, the queued jobs (`jobs`) and the interactive sessions no processor took yet (`sessions`) that `jobs:claim` would lease now, so those of active projects only. This lets a scheduler start a processor when it is needed and leave nothing running otherwise. The claim is checked and used up like any other (its signature does not cover `watch`), and the server counts it as the processor reaching it: members see the processor as online, and a session that waits as starting. A scheduler SHOULD ask every few seconds, and need not ask while the worker runs.

### 4.2 Pairing codes (since 1.57.0)

A processor or export worker that another institution runs joins a project with a short code that one of its admins makes and reads to its operator, instead of the descriptor, keys, token and root travelling by hand.

| Method and path | Request | Response |
| --- | --- | --- |
| `POST /v1/processors/pairings/redeem` | `pairing-redeem-request` | 200 `pairing-redeem-response`; 404 `invalid-code`, 409 `wrong-kind`, 422 `descriptor-invalid`, 429 `rate-limited` |
| `POST /v1/processors/pairings/{pairingId}/collect` | `pairing-collect-request` | 200 `pairing-collect-response`; 401 `invalid-claim`, 404, 409 `processor-revoked` |

- **The code.** Eight characters of `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, shown as `ABCD-2345`; case, spaces and dashes do not matter. It works once and expires 15 minutes after the admin made it. The server keeps a keyed hash only. Wrong codes count against the client network and the whole instance; past either limit every code is refused with 429 until the window ends.
- **Redeem.** No `Authorization` header: the code is the credential, once. The request names the program's kind (`processor` or `export-worker`, which must be the code's: `wrong-kind` leaves the code usable), the exact bytes of its descriptor file, valid against that kind's descriptor schema, and both public keys. The pairing then lasts one hour.
- **Registration.** The admin's client registers the program from what it sent (§5, or the export API's registration), signed as always, then hands the server the registration and the project's root (member endpoints below). Nothing a pairing carries replaces a check of the registration.
- **Collect.** The request is a processor claim (specs/ygg1 §6.6), checked as in §4.1 (the same last-claim time, so a claim is accepted once on either route), whose keys must be the ones sent with the code. While the admin has not registered it, `status` is `entered`; a processor asks again every few seconds. Then `status` is `connected`, with the registration ID, a new token (any earlier one stops working) and the root. The processor MUST check the project's log against that root (§2, Pinning) before it keeps the token; an operator who has the root from the admin compares it, and refuses another.
- **Trust.** The root comes through the server: it is the root of the log the admin's client verified, as trustworthy as the server during the pairing, and the processor pins it.

| Member endpoint | Who | Request | Response |
| --- | --- | --- | --- |
| `POST /v1/projects/{projectId}/pairings` | admin | `{kind}` | 201 `{pairing, code}` (the code only here); 409 `too-many-pairings` (5 open) |
| `GET /v1/projects/{projectId}/pairings[/{pairingId}]` | admin | — | 200: status `waiting`, `entered`, `registered` or `connected`, with the descriptor bytes and public keys once entered |
| `POST /v1/projects/{projectId}/pairings/{pairingId}/complete` | admin | `{processor, root}` | 200; 409 `pairing-not-entered`, `pairing-mismatch` (other keys or descriptor bytes), `root-mismatch` |
| `DELETE /v1/projects/{projectId}/pairings/{pairingId}` | admin | — | 204 |

## 5. Member endpoints

These endpoints are called from a member's browser session, not with a processor token.

| Method and path | Who | Request | Response |
| --- | --- | --- | --- |
| `POST /v1/projects/{projectId}/processors` | admin | `registration-request` | 201 `registration-response` |
| `POST /v1/projects/{projectId}/processors/{processorId}/token` | admin | — | 200 `token-response` |
| `DELETE /v1/projects/{projectId}/processors/{processorId}/token` | admin | — | 204 |
| `POST /v1/projects/{projectId}/jobs` | admin, or annotator allowed to run processors | `job-create-request` | 201 `job` |
| `POST /v1/projects/{projectId}/jobs/{jobId}:cancel` | admin, or the member who created the job | — | 200 `job` |
| `POST /v1/projects/{projectId}/jobs:mark-seen` | admin | `{"jobIds": [...]}` or `{"allFailed": true}` | 200 `{"marked", "more"}` |

- **Registration.**
  - The manifest MUST contain a processor entry with the request's `processor` ID and the same `access`.
  - The signed `processor` record (specs/ygg1 §13.3) commits to the registration ID, the manifest entry ID, the SHA-256 of the exact descriptor bytes, both public keys and the access mode. The admin's client generates the registration ID (UUIDv7); the server adopts it as the processor's `id`. The server checks the record structurally and appends it to the signed log; clients and the processor verify it.
  - The token appears only in this response.
- **Seen failures.** An admin marks `failed` and `expired` jobs seen (other jobs and those already seen are left as they are; `allFailed` marks up to 1000 a request, `more` says whether others are left). The project's failed-job warnings stop counting them; each is audited `job.seen`.
- **Token rotation and revocation.** Rotation replaces the token and the old one stops working at once. Revocation sets the processor to `revoked`. Revoking a full-project processor also needs an epoch rotation.
- **Job creation.**
  - The client sends the targets, the parameters (a `GrantedPayload`, also for full-project access), and, for per-job access, one `KeyGrant` per input object: every patient, study, series, asset and annotation the job reads.
  - The server rejects grants for non-current epochs and requests whose grants do not cover the inputs.
  - The inputs' annotations are those of the bound tasks (§2 rule 7b), and every target must have each required annotation (`missing-annotation`, 422, naming the task when the input is bound). Since 1.81.0 a target may lack one the descriptor marks `optional`: the job then reads, and is granted, only what is there.
  - Triggers (`manual`, `on-upload`) run in clients, because only clients can re-seal keys. Since 1.28.0 the request names its `trigger`: an `on-upload` job has exactly one target and the server keeps one per processor and target (`job-exists`, 409, naming the existing job), so a client may start on-upload jobs again (a resumed upload, or the chaining of a derived series, spec §10) without running them twice.

Job and log listings for members, and the audit entries for every job and key grant, belong to the project API. They are not part of this contract.

## 6. Interactive sessions (since 1.10.0)

An interactive processor (descriptor trigger `interactive`, with `interaction`) answers a member while they work: the member's client sends prompts, the processor answers each one, and the server relays what both send without being able to read it. A **session** is a job like any other, kept open while the member works.

### 6.1 Creating and claiming

- The member's client creates the job with `session: true` (`job-create-request`) on one series target, with parameters (an empty object when the descriptor has none: the session key derives from their key, specs/ygg1 §4.4), the statement and the per-job grants of the series' inputs, as for any per-job job. A `transcribe` session (since 1.18.0) reads nothing of the project: its job has no inputs, so its grants are empty; the series names where the member works, for the site and the audit. The server refuses a session for a processor whose descriptor has no `interaction` (422 `not-interactive`) and one without parameters (422 `parameters-required`).
- A processor that serves sessions claims with `session: true`; one that runs batch jobs claims without it, and never receives a session. The lease says `session: true`. The processor verifies the statement, opens the parameters and the inputs as for any job, reports the job `running` (a heartbeat), and connects (below). It keeps sending heartbeats while the session lasts.
- **A session never runs twice.** A session whose lease expires is cancelled, not requeued; a queued session whose member has not been connected for the server's idle time (`YGG_SESSION_IDLE_SECONDS`, 300 s by default) is cancelled.

### 6.2 The WebSockets

| Who | URL | Authentication |
| --- | --- | --- |
| The member who created the job | `GET /v1/projects/{projectId}/jobs/{jobId}/session` | the session cookie, and the web app's `Origin` |
| The processor | `GET /v1/processors/{processorId}/jobs/{jobId}/session?lease={leaseId}` | `Authorization: Bearer <token>`, and the job's current lease |

Each side has at most one connection per session; a second one is refused. The server accepts the upgrade and closes refused connections with a code: 4401 not authenticated, 4403 not allowed (another member's session, a missing or foreign `Origin`), 4404 no such job, 4409 not a session, not open, the lease is not current, or already connected.

- **Binary frames** carry the session's messages, each the exact bytes of one sealed `session-message` (specs/ygg1 §4.4), at most 1 MiB (1,048,576 bytes). The server relays each to the other side, in order, as it is; it stores none. A frame over the limit ends the session.
- **Text frames** come from the server only: JSON objects with an `event`. `waiting`: the processor is not connected yet (to the member, on connecting). `busy` (since 1.73.0; to the member, while it waits): the processor is serving other sessions; `ahead` is how many more wait before this one. It comes again when `ahead` changes, and `waiting` when the processor serves none any more. `connected`: the processor connected (to the member). `ended`, with a `reason`: the session is over and the server closes the socket (`member-left`, `processor-left`, `idle`, `cancelled`, `lease-lost`, `signed-out`, `too-large`, `protocol`, `yielded` (since 1.73.0: it gave way to a session that waited, below), `ended` (it had already ended), `relay-lost` (the server lost frames between its processes)). A side sends no text frames.
- **The sides connect in either order.** What the processor sends before the member is connected is held, not lost: the server reads its first frame and no more, and relays it once the member's socket is open. A processor whose member does not come within 30 s ends (`member-left`).
- **The member sends nothing before the processor's first message** (`ready` below): a binary frame from the member while the processor is not connected ends the session (`protocol`).
- **The end.** The session ends when the member's socket closes, when the processor's closes, when the member's sign-in session ends or is revoked, after the idle time without a message from the member (counted from when the processor connected; waiting for a `busy` processor is not idling), when it gives way, or when the job is cancelled or its lease is lost. The server sends `ended` to both sides and closes both sockets; a processor whose session ended completes the job (`:complete`), which then holds no outputs. Members' clients also end the session on Lock and on sign-out (closing the socket and cancelling the job).

- **Giving way** (since 1.73.0). A processor serves a few sessions at a time (the reference SDK one, `--jobs`). While another session waits for the same processor, one that has been quiet for a minute (the last message was the processor's, and the member sent nothing since) ends with `yielded`. The processor completes its job as after any `ended`, and claims the next. A member's client that wants the processor again opens another session.

### 6.3 Messages

Each side numbers what it sends from 0 (`seq`, specs/ygg1 §4.4) and opens what it receives in the order received: a message that does not open ends the session on that side. The plaintext of a message is

```
u32be(h) ‖ header ‖ body
```

where `header` is `h` bytes of UTF-8 JSON, an object with a string `type`, and `body` the remaining bytes (possibly none). The types depend on the descriptor's `interaction.mode`; a side ignores a type it does not know, and answers what it cannot do with `error`.

**`segment` mode.** Positions are in the target series' canonical volume geometry (`specs/geometry/volume-v1.md`): index axes 0 (i), 1 (j) and 2 (k). A slice is the plane of index `slice` along axis `axis`; on it, `x` and `y` are the indices along the other two axes in increasing axis order (for axis 2: `x` = i, `y` = j), integers from 0.

| Type | From | Header | Body |
| --- | --- | --- | --- |
| `ready` | processor | `{"type": "ready"}`: the inputs are open; its first message | none |
| `prompt` | member | `id` (a positive integer, increasing), `axis` (0, 1 or 2), `slice`, `points`: an array of `{"x", "y", "positive"}` (`positive` false: a point outside the object, the descriptor's `negative-point`), and optionally `box`: `{"min": [x, y], "max": [x, y]}`. Each prompt is complete: it holds every point placed on the slice so far | none |
| `mask` | processor | `id` (the prompt's), `axis`, `slice`, `width` and `height` (the slice's extents along `x` and `y`), optionally `score` (0 to 1) | the mask as run lengths: `u32be` counts alternating background and object, starting with background (possibly 0), over the pixels `x + width·y`, summing to `width·height` |
| `error` | processor | `id` (the prompt's, if any) and `message` | none |

The member's client shows a mask as a proposal, which the member keeps (on a labelmap task, painted on that slice of the mask with the chosen label; on a polygon task, its outline as a new polygon), edits or discards. A processor's results are not signed (specs/ygg1 §4.4): once kept, they are the member's own work.

**`segment` mode with volume results** (since 1.49.0; descriptor `interaction.result` `volume`). The processor holds **one object** in the series, in 3D, which every prompt changes: the member adds interactions on any slice of any axis, one per message, takes the last one back, or starts over. The member's client keeps its own copy of the object's mask, a byte per voxel of the series, and the processor answers each message with the part of the mask that changed. Members send `add`, `undo` and `reset` instead of `prompt`; positions on a slice are as above.

| Type | From | Header | Body |
| --- | --- | --- | --- |
| `add` | member | `id` (a positive integer, increasing, shared with `undo` and `reset`), `axis`, `slice`, `positive` (false: the interaction marks the background, outside the object), and exactly one of `point` (`{"x", "y"}`), `box` (`{"min": [x, y], "max": [x, y]}`, corners included; only when the descriptor's `prompts` has `box`) and `stroke` (`{"kind": "scribble" or "lasso", "min": [x, y], "max": [x, y]}`: the crop of the slice the stroke lies in, corners included; only when `prompts` has that kind) | a stroke's crop as run lengths over the pixels `(x − min.x) + w·(y − min.y)`, `w` and `h` the crop's extents, `u32be` counts as for `mask`: for a scribble the pixels it passes over, for a lasso the pixels it encloses; none for a point or a box |
| `undo` | member | `id`: take back the last `add` (one level; a second `undo` in a row has nothing to take back) | none |
| `reset` | member | `id`: forget every interaction; the object becomes empty and the next `add` starts a new one | none |
| `volume` | processor | `id` (the message's), `last` (`true` on the final `volume` of an answer, absent otherwise), and, when the object changed, `min` and `max` (`[i, j, k]`, corners included): a region of the series' voxels | the region's new mask as run lengths over the voxels `(i − min_i) + W·((j − min_j) + H·(k − min_k))`, `W` and `H` its extents along i and j, starting with background as for `mask`; none without a region |
| `error` | processor | `id` (the message's, if any) and `message`: nothing changed | none |

- **Every member message gets one answer**: one or more `volume` messages, the last with `last`, or one `error`. A region replaces those voxels of the member's copy; voxels outside every region of an answer are unchanged. A processor whose region's body would not fit in a message (1 MiB sealed) splits it into regions of consecutive `k` ranges, each a `volume` message of its own; one with no region at all (nothing changed, or nothing to take back after `undo`) is a single `volume` with `last` and no `min`.
- **The member answers in order.** A member's client sends the next message only once the last one's answer is complete (`last`, or `error`), so each answer is about the object as the member's copy holds it.
- The client shows the object on every slice as a proposal, which the member keeps (on a labelmap task, painted on the whole mask with the chosen label; on a polygon task, its outline on the slice of the last `add`) or discards; it sends `reset` after either.

**`segment` mode with frame results** (since 1.55.0; descriptor `interaction.result` `frames`, a processor that reads videos). The processor holds **one object through every frame** of the target series' video (its one `ygg.video@1` asset), as a video tracker does: a point or box on one frame is carried forwards and backwards through the whole video. The member's client keeps its own copy of the object's masks, a byte per pixel of every frame, and the processor answers each message with the part that changed. Frames are numbered from 0 in presentation order, as an annotation's `frame` (the player's frame n + 1); on a frame, `x` is the column and `y` the row of the video's pixel grid (`video.width` × `video.height`), from the top-left pixel. The messages are those of volume results with a frame in place of the slice, and `frames` answers in place of `volume`:

| Type | From | Header | Body |
| --- | --- | --- | --- |
| `add` | member | `id` (a positive integer, increasing, shared with `undo` and `reset`), `frame`, `positive` (false: a point outside the object, the descriptor's `negative-point`), and exactly one of `point` (`{"x", "y"}`) and `box` (`{"min": [x, y], "max": [x, y]}`, corners included; only when the descriptor's `prompts` has `box`; a box is always around the object) | none |
| `undo` | member | `id`: take back the last `add` (one level) | none |
| `reset` | member | `id`: forget every interaction; the object becomes empty | none |
| `frames` | processor | `id` (the message's), `last` (`true` on the final `frames` of an answer, absent otherwise), and, when the object changed, `min` and `max` (`[x, y, frame]`, corners included): a region of the video's pixels through consecutive frames | the region's new masks as run lengths over the pixels `(x − min_x) + W·((y − min_y) + H·(frame − min_frame))`, `W` and `H` its extents along x and y, starting with background as for `mask`; none without a region |
| `error` | processor | `id` (the message's, if any) and `message`: nothing changed | none |

- Answers follow the rules of volume results: every member message gets one or more `frames` messages, the last with `last`, or one `error`; a region replaces those pixels of the member's copy; a region whose body would not fit in a message is split into regions of consecutive frames; the member sends the next message only once the last one's answer is complete.
- The client shows the object on every frame as a proposal, which the member keeps on an asset-level labelmap task of the video (one mask per frame, `frame` in the envelope): each frame the object covers gets the object's pixels in the chosen label, in the member's mask of that frame (made when there is none), on the frames the task annotates (its `frameRate`); or discards. It sends `reset` after either.

**`transcribe` mode** (since 1.18.0). The member dictates while holding push-to-talk; each press is an **utterance**, numbered from 1. Audio is 16-bit signed little-endian PCM, mono, at 16,000 samples a second, sent as it is captured (about every quarter of a second).

| Type | From | Header | Body |
| --- | --- | --- | --- |
| `ready` | processor | `{"type": "ready"}`: its first message | none |
| `audio` | member | `utterance` (a positive integer, increasing), `chunk` (from 0, increasing within the utterance) | PCM samples, an even number of bytes, at most 64,000 (2 s) |
| `end` | member | `utterance`: the member released push-to-talk; nothing more comes for it | none |
| `partial` | processor | `utterance`, `text`: the whole text heard so far in the utterance, which replaces the previous partial | none |
| `final` | processor | `utterance`, `text`: the utterance's text, once it has its `end`; its last message about the utterance | none |
| `error` | processor | `utterance` (if any) and `message` | none |

The member's client shows partial text while the member speaks and the final text as a proposal, which the member keeps on the task (appended to the answer, then edited like any text) or discards. Keeping the recording is the task's setting, never the processor's (`ygg.value.text@1` `voice`): with `transcript-and-audio` the member's client keeps the utterance's samples and, when the member keeps the text, stores them as an encrypted WAV derived asset the answer lists. The processor declares that it keeps no audio (descriptor `interaction.retainsAudio`, false). An utterance lasts at most 5 minutes.
