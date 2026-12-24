"""Automatic jobs that the server starts itself, in open projects (YGG1 1.14; owner decision of 29
November 2026).

In an end-to-end encrypted project only members can grant a processor the keys of its inputs,
so automatic triggers run in members' browsers (architecture §12): an upload starts its
processors, and the chaining and ready passes of whoever has the workspace open start the rest.
In an open project (spec §8) the server holds the project key through its escrow anyway, so it
runs those passes itself, every minute, and nobody needs to keep a page open:

- **New data.** For each active registration whose pipeline step runs on upload and whose
  descriptor requires no annotations, one job per new target at its level (series of its
  modalities, or their study or patient; of the modality entries of the tasks it writes, when
  they name one: ``inputs.output_modalities``), for series created after the registration whose
  upload is over: every source asset the uploader announced is complete and none has changed
  for ``SETTLE``. A derived series counts once its job succeeded, unless a processor of its
  derivation chain is this one (no loops; ``CHAIN_DEPTH``); it is then recorded chained.
- **Stacked processors.** For each such registration whose descriptor requires annotations, one
  job per target the server lists as ready (``inputs.ready_targets``).
- **Never on older data.** Both passes take only data that arrived since
  ``projects.automatic_since`` (``inputs.arrived_since``): the project's creation or, for a
  project older than migration 0084, the moment that migration ran. Until then the worker had no
  key and started nothing; giving it one must not start years of uploads. Members run a processor
  on older data themselves ("Run on every series").

Each job is what a member's client would create: the descriptor's default parameters, sealed
under their derived key and granted to the processor (`bound-job-parameters`, §4.2), the keys of
exactly its inputs granted for this job (`bound-object-key-grant`; none for full-project access),
the run tag members compute (contracts 1.54.0), and a job statement (§6.3) whose signer is the
project and whose signature is the escrow signer's, which processors accept only in a log with
an `escrow-signer` record. The server keeps one automatic job per processor and target, as it
does for members' clients, so a browser that still triggers changes nothing.

The API still never decrypts data: it derives and re-seals keys, as it already re-wraps the
project key to members (``projects.escrow``).
"""

import base64
import json
import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import ScalarResult, Select, and_, exists, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.annotations.models import AnnotationRevision
from ygg_api.data.models import Asset, AssetRole, AssetState, KeyMode, Patient, Series, Study
from ygg_api.errors import ProblemError
from ygg_api.processors import inputs, pipeline
from ygg_api.processors.inputs import InputRef
from ygg_api.processors.models import (
    InputKind,
    Job,
    JobInput,
    JobStatus,
    JobTrigger,
    Processor,
    ProcessorAccess,
    ProcessorKind,
    ProcessorStatus,
)
from ygg_api.processors.schema import JobTarget
from ygg_api.projects import escrow, log
from ygg_api.projects.authz import Permission, ProjectAccess, Role
from ygg_api.projects.models import (
    KeyEpoch,
    KeyWrap,
    LogRecord,
    Membership,
    Project,
    ProjectStatus,
)
from ygg_api.settings import Settings, get_settings
from yggdrasil_processor.crypto import (
    BoundContext,
    EpochKey,
    GrantsDigest,
    JobStatement,
    LogState,
    StatementGrant,
    StatementTarget,
    Ygg1Error,
    decode_record,
    derive_object_key,
    epoch_secret,
    grants_digest,
    open_key,
    parameters_hash,
    public_key_of,
    seal_bound_object,
    seal_key,
    sign_job_statement,
    statement_parameters,
    uuid7,
)

logger = logging.getLogger(__name__)

TASK = "processors.autorun"
SETTLE = timedelta(seconds=60)
"""How long an upload must have been quiet before the server takes it as over."""
CHAIN_DEPTH = 16
"""How far a derived series' chain is followed for the loop guard, as members' clients do."""
MAX_TARGETS = 200
"""Targets per processor and pass: the next pass, a minute later, takes the rest."""
RUN_TAG_OBJECT = "00000000-0000-7000-8000-000000000001"
"""The fixed object ID whose derived key tags runs, as members' clients use it."""


def default_parameters(schema: Any) -> dict[str, Any]:
    """The parameters of an automatic run: each field's default, as members' clients build them
    (``initialValues(parameterForm(schema))``); none for a schema their form cannot show."""
    if not isinstance(schema, dict):
        return {}
    allowed = {"$schema", "type", "properties", "required", "additionalProperties", "title"}
    properties = schema.get("properties", {})
    required = schema.get("required", [])
    if (
        not set(schema) <= allowed | {"description"}
        or not isinstance(properties, dict)
        or any(key not in properties for key in required if isinstance(key, str))
        or not all(_form_field(p) for p in properties.values())
    ):
        return {}
    return {key: p["default"] for key, p in properties.items() if "default" in p}


def _form_field(schema: Any) -> bool:
    """Whether members' parameter form shows this property as a field (``fieldOf``)."""
    if not isinstance(schema, dict):
        return False
    options = schema.get("enum")
    if isinstance(options, list):
        return bool(options) and all(
            isinstance(o, str | int | float | bool) and o is not None for o in options
        )
    if "const" in schema:
        return False
    kind = schema.get("type")
    if kind in ("boolean", "number", "integer"):
        return True
    if kind == "string":
        return "pattern" not in schema and "format" not in schema
    if kind == "array":
        items = schema.get("items")
        return isinstance(items, dict) and (
            items.get("type") == "string" or isinstance(items.get("enum"), list)
        )
    return False


def canonical_json(value: Any) -> str:
    """Members' ``canonicalJson``: object keys sorted, no spaces."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


class _Keys:
    """The epoch keys of an open project, opened from their escrow wraps as needed."""

    def __init__(self, db: AsyncSession, project: Project, state: LogState, held: bytes) -> None:
        self.db, self.project, self.state, self.held = db, project, state, held
        self._epochs: dict[int, EpochKey] = {}

    async def epoch(self, number: int) -> EpochKey:
        if (found := self._epochs.get(number)) is not None:
            return found
        sealed = await self.db.scalar(
            select(KeyEpoch.escrow).where(
                KeyEpoch.project_id == self.project.id, KeyEpoch.epoch == number
            )
        )
        if sealed is None:
            raise Ygg1Error("rejected", f"epoch {number} has no escrow wrap")
        private = open_key(
            self.held,
            sealed,
            purpose="bound-epoch-key",
            subject_id=str(self.project.id),
            epoch=number,
            root=self.state.root,
        )
        public = public_key_of(private)
        logged = self.state.epochs.get(number)
        if logged is None or logged.public_key != public:
            raise Ygg1Error("rejected", f"the escrow wrap of epoch {number} is not its key")
        key = EpochKey(number, public, private)
        self._epochs[number] = key
        return key

    async def derived(self, object_id: str, number: int) -> bytes:
        secret = epoch_secret(str(self.project.id), await self.epoch(number))
        return derive_object_key(secret, object_id)

    async def sealed(self, object_id: str, number: int, sealed_key: bytes) -> bytes:
        return open_key(
            (await self.epoch(number)).private_key,
            sealed_key,
            purpose="object-key",
            subject_id=object_id,
            epoch=number,
        )


async def _object_keys(
    db: AsyncSession, project: Project, needed: list[InputRef]
) -> dict[uuid.UUID, tuple[int, KeyMode, bytes | None]]:
    """Each input's key epoch, mode and sealed key, as its row holds them."""
    found: dict[uuid.UUID, tuple[int, KeyMode, bytes | None]] = {}
    by_kind: dict[InputKind, list[InputRef]] = {}
    for ref in needed:
        by_kind.setdefault(ref.kind, []).append(ref)
    entity_models: dict[InputKind, type[Patient] | type[Study] | type[Series]] = {
        InputKind.PATIENT: Patient,
        InputKind.STUDY: Study,
        InputKind.SERIES: Series,
    }
    for kind, model in entity_models.items():
        ids = [ref.id for ref in by_kind.get(kind, [])]
        if ids:
            rows: ScalarResult[Patient | Study | Series] = await db.scalars(
                select(model).where(model.id.in_(ids))
            )
            for row in rows:
                found[row.id] = (row.epoch, row.key_mode, row.sealed_key)
    asset_ids = [ref.id for ref in by_kind.get(InputKind.ASSET, [])]
    if asset_ids:
        for asset in await db.scalars(select(Asset).where(Asset.id.in_(asset_ids))):
            found[asset.id] = (asset.epoch, asset.key_mode, asset.sealed_key)
    for ref in by_kind.get(InputKind.ANNOTATION, []):
        revision = await db.get(AnnotationRevision, (ref.id, ref.revision or 0))
        if revision is not None:
            found[ref.id] = (revision.epoch, revision.key_mode, revision.sealed_key)
    return found


def _stand_in(project: Project) -> ProjectAccess:
    """Every site, as an admin: what the server's own passes read. Never stored."""
    membership = Membership(project_id=project.id, role=Role.ADMIN)
    return ProjectAccess(project=project, membership=membership, permissions=frozenset(Permission))


async def start_job(
    db: AsyncSession,
    project: Project,
    state: LogState,
    keys: _Keys,
    signer_seed: bytes,
    processor: Processor,
    entry: dict[str, Any],
    target: JobTarget,
) -> Job | None:
    """Creates one automatic job, as a member's client would; None when the processor holds one
    on this target already, or the target has nothing to read (yet)."""
    if await db.scalar(
        select(Job.id).where(
            Job.processor_id == processor.id,
            Job.trigger == JobTrigger.ON_UPLOAD,
            Job.trigger_target_id == target.id,
        )
    ):
        return None
    logged = state.processors.get(str(processor.id))
    if logged is None or not logged.active:
        return None
    try:
        site, needed = await inputs.collect(
            db, _stand_in(project), processor.descriptor, [target], entry
        )
    except ProblemError:
        # Not ready (an input missing, a target gone): the next pass tries again.
        return None
    job_id = uuid7()
    current = project.epoch
    per_job = processor.access is ProcessorAccess.PER_JOB
    grants: list[tuple[InputRef, bytes]] = []
    if per_job:
        rows = await _object_keys(db, project, needed)
        for ref in needed:
            row = rows.get(ref.id)
            if row is None:
                return None
            epoch, mode, sealed = row
            key = (
                await keys.derived(str(ref.id), epoch)
                if mode is KeyMode.DERIVED or sealed is None
                else await keys.sealed(str(ref.id), epoch, sealed)
            )
            grants.append(
                (
                    ref,
                    seal_key(
                        logged.x25519,
                        key,
                        purpose="bound-object-key-grant",
                        subject_id=str(ref.id),
                        epoch=epoch,
                        root=state.root,
                    ),
                )
            )
    values = default_parameters(processor.descriptor.get("parameters"))
    plaintext = json.dumps(values, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    parameters_id = uuid7()
    parameters_key = await keys.derived(parameters_id, current)
    ciphertext = seal_bound_object(
        parameters_key,
        plaintext,
        BoundContext.job_parameters(str(project.id), job_id),
        object_id=parameters_id,
    )
    granted_parameters = seal_key(
        logged.x25519,
        parameters_key,
        purpose="bound-object-key-grant",
        subject_id=parameters_id,
        epoch=current,
        root=state.root,
    )
    run_key = await keys.derived(RUN_TAG_OBJECT, current)
    run_tag = parameters_hash(run_key, canonical_json([processor.entry_id, values]).encode("utf-8"))
    digest: GrantsDigest | None = (
        grants_digest(StatementGrant(str(ref.id), ref.epoch, key) for ref, key in grants)
        if per_job
        else None
    )
    statement, signature = sign_job_statement(
        signer_seed,
        JobStatement(
            root=state.root,
            job_id=job_id,
            signer=str(project.id),
            processor_id=str(processor.id),
            targets=(StatementTarget(target.kind, str(target.id)),),
            parameters=statement_parameters(parameters_id, current, ciphertext),
            grants=digest,
        ),
    )
    job = Job(
        id=uuid.UUID(job_id),
        project_id=project.id,
        processor_id=processor.id,
        created_by=None,
        site_id=site,
        status=JobStatus.QUEUED,
        targets=[target.model_dump(mode="json")],
        parameters={
            "id": parameters_id,
            "epoch": current,
            "key": _b64(granted_parameters),
            "ciphertext": _b64(ciphertext),
        },
        statement=statement,
        statement_signature=signature,
        trigger=JobTrigger.ON_UPLOAD,
        trigger_target_id=target.id,
        run_tag=bytes.fromhex(run_tag),
    )
    try:
        async with db.begin_nested():
            db.add(job)
            await db.flush()
    except IntegrityError:
        # A member's client started it in the meantime: one per processor and target.
        return None
    if needed:
        await db.execute(
            insert(JobInput),
            [
                {
                    "job_id": job.id,
                    "object_id": ref.id,
                    "kind": ref.kind,
                    "revision": ref.revision,
                    "epoch": ref.epoch if per_job else None,
                    "grant": key if per_job else None,
                }
                for ref, key in (grants if per_job else [(ref, b"") for ref in needed])
            ],
        )
    await audit.append(
        db,
        audit.AuditAction.JOB_CREATE,
        actor_id=None,
        object_id=job.id,
        project_id=project.id,
        site_id=site,
    )
    return job


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


async def _new_targets(
    db: AsyncSession, project: Project, processor: Processor, entry: dict[str, Any]
) -> list[tuple[JobTarget, Series]]:
    """New data for an automatic processor that requires no annotations: series its step takes
    (of its modalities and, when there are any, of ``inputs.output_modalities``) created after its
    registration and the project's ``automatic_since``, uploaded completely and quiet for
    ``SETTLE`` (a derived series once its job succeeded and before it was chained), each with its
    target at the processor's level that has no automatic job of the processor yet."""
    descriptor = processor.descriptor
    level: str = descriptor["inputs"]["level"]
    settled = datetime.now(UTC) - SETTLE
    incomplete = exists().where(
        Asset.series_id == Series.id,
        Asset.role == AssetRole.SOURCE,
        Asset.state != AssetState.COMPLETE,
        Asset.deleted_at.is_(None),
    )
    recent = exists().where(
        Asset.series_id == Series.id,
        Asset.role == AssetRole.SOURCE,
        Asset.deleted_at.is_(None),
        Asset.updated_at > settled,
    )
    column = {"series": Series.id, "study": Series.study_id, "patient": Study.patient_id}[level]
    triggered = exists().where(
        Job.processor_id == processor.id,
        Job.trigger == JobTrigger.ON_UPLOAD,
        Job.trigger_target_id == column,
    )
    modalities = await inputs.output_modalities(db, project, entry)
    rows = await db.execute(
        select(Series, Study.patient_id)
        .join(Study, Study.id == Series.study_id)
        .where(
            Series.project_id == project.id,
            Series.deleted_at.is_(None),
            Series.pending.is_(False),
            Series.plugin.in_(descriptor["inputs"]["modalities"]),
            *([Series.modality.in_(modalities)] if modalities is not None else []),
            Series.created_at >= processor.created_at,
            inputs.arrived_since(project.automatic_since),
            ~incomplete,
            ~recent,
            ~triggered,
            # An upload is over once every announced source asset is in; a derived series
            # (no announcement) once its job succeeded, and only until it was chained.
            and_(
                Series.derived_from_series_id.is_(None),
                Series.expected_assets.is_(None) | (Series.asset_count >= Series.expected_assets),
            )
            | and_(Series.derived_from_series_id.is_not(None), Series.chained_at.is_(None)),
        )
        .order_by(Series.created_at)
        .limit(MAX_TARGETS)
    )
    found: list[tuple[JobTarget, Series]] = []
    seen: set[uuid.UUID] = set()
    for series, patient_id in rows:
        if series.derived_from_series_id is not None and level != "series":
            continue
        target_id = {"series": series.id, "study": series.study_id, "patient": patient_id}[level]
        if target_id in seen:
            continue
        if series.derived_from_series_id is not None and await _in_chain(
            db, series, processor.entry_id
        ):
            continue
        seen.add(target_id)
        found.append((JobTarget(kind=level, id=target_id), series))
    return found


async def _in_chain(db: AsyncSession, series: Series, entry_id: str) -> bool:
    """Whether a processor of this pipeline step wrote ``series`` or a series it derives from."""
    current: Series | None = series
    for _ in range(CHAIN_DEPTH):
        if current is None or current.derived_from_series_id is None:
            return False
        if current.creator_processor_id is not None:
            writer = await db.get(Processor, current.creator_processor_id)
            if writer is not None and writer.entry_id == entry_id:
                return True
        current = await db.get(Series, current.derived_from_series_id)
    return False


async def run_project(db: AsyncSession, settings: Settings, project: Project) -> int:
    """One pass over an open project: the jobs it started."""
    state = await log.log_state(db, project.id)
    seed = escrow.signer_seed(settings)
    held = escrow.private_key(settings)
    if (
        state is None
        or seed is None
        or held is None
        or state.escrow is None
        or state.escrow != public_key_of(held)
        or state.escrow_signer != escrow.signer_public_key(settings)
        or project.epoch == 0
    ):
        return 0
    keys = _Keys(db, project, state, held)
    started = 0
    rows = await db.scalars(
        select(Processor).where(
            Processor.project_id == project.id,
            Processor.kind == ProcessorKind.PROCESSOR,
            Processor.status == ProcessorStatus.ACTIVE,
        )
    )
    access = _stand_in(project)
    complete = True
    for processor in rows:
        entry = await pipeline.step(db, project, processor.entry_id)
        descriptor = processor.descriptor
        if (
            entry is None
            or entry["trigger"] != "on-upload"
            or "on-upload" not in descriptor.get("triggers", [])
            or inputs.transcribes(descriptor)
        ):
            continue
        if processor.access is ProcessorAccess.FULL_PROJECT and (
            await db.get(KeyWrap, (project.id, processor.id, project.epoch)) is None
        ):
            continue
        if inputs.awaited(descriptor):
            targets = await inputs.ready_targets(
                db, access, processor, entry, None, MAX_TARGETS, since=project.automatic_since
            )
        else:
            targets = [target for target, _ in await _new_targets(db, project, processor, entry)]
        complete = complete and len(targets) < MAX_TARGETS
        for target in targets:
            if await start_job(db, project, state, keys, seed, processor, entry, target):
                started += 1
    # Derived series every automatic processor has now seen: chained, as members' clients mark
    # them. A pass that left targets for the next one marks none.
    if not complete:
        return started
    pending = await db.scalars(
        select(Series).where(
            Series.project_id == project.id,
            Series.derived_from_series_id.is_not(None),
            Series.pending.is_(False),
            Series.chained_at.is_(None),
            Series.deleted_at.is_(None),
        )
    )
    now = datetime.now(UTC)
    for series in pending:
        series.chained_at = now
    return started


_reported: frozenset[uuid.UUID] = frozenset()
"""The projects this worker last said it holds no key of: said once, not every minute."""


async def _without_key(db: AsyncSession, settings: Settings) -> frozenset[uuid.UUID]:
    """Active open projects with a processor whose log names an escrow key this worker does not
    hold: nothing starts there by itself. Logged when that changes; the console's Status page says
    it too (`instance.project_keys`)."""
    global _reported
    held = escrow.public_key(settings)
    rows = await db.execute(
        select(LogRecord.project_id, LogRecord.record).where(
            LogRecord.type == "escrow", LogRecord.project_id.in_(_with_processors())
        )
    )
    missing = frozenset(
        project_id
        for project_id, record in rows
        if decode_record(record).bytes_field("x25519") != held
    )
    if missing and missing != _reported:
        logger.error(
            "Automatic processors do not start in %d open project(s): this worker does not hold "
            "their key. Give the worker service the API's YGG_OPEN_PROJECTS_KEY",
            len(missing),
            extra={"projects": sorted(map(str, missing))},
        )
    elif _reported and not missing:
        logger.info("This worker holds the key of every open project")
    _reported = missing
    return missing


def _with_processors() -> Select[uuid.UUID]:
    """The active open projects with an active processor."""
    return select(Project.id).where(
        Project.open.is_(True),
        Project.status == ProjectStatus.ACTIVE,
        Project.epoch > 0,
        exists().where(
            Processor.project_id == Project.id,
            Processor.status == ProcessorStatus.ACTIVE,
        ),
    )


@jobs.app.periodic(cron="* * * * *")
@jobs.app.task(name=TASK, **jobs.alone(TASK))
async def autorun_task(timestamp: int) -> None:
    """The server's pass over every active open project, each in its own transaction."""
    del timestamp
    settings = get_settings()
    async with jobs.session() as db:
        missing = await _without_key(db, settings)
        project_ids = [i for i in await db.scalars(_with_processors()) if i not in missing]
    for project_id in project_ids:
        async with jobs.session() as db:
            project = await db.scalar(
                select(Project).where(Project.id == project_id).with_for_update()
            )
            if project is None:
                continue
            try:
                started = await run_project(db, settings, project)
                await db.commit()
            except Exception:
                await db.rollback()
                logger.exception("Automatic jobs failed", extra={"project": str(project_id)})
                continue
        if started:
            logger.info(
                "Automatic jobs started", extra={"project": str(project_id), "jobs": started}
            )
