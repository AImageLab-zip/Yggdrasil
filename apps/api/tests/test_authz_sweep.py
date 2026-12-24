"""Authorization sweep: every operation of the OpenAPI document by every kind of caller.

``GATES`` is the reviewed contract: what each operation requires. The sweep fails when the
document gains an operation the table does not list, so a new route cannot ship without a
decision. Each operation is then called by every actor, with path IDs that exist where the gate
depends on them (the project) and random ones elsewhere, and an empty or minimal body. The test
checks only the gate: callers without access are refused the way the gate refuses (401, 403, or
404 for non-members, which must not learn that a project exists), and callers with access get
past it (any answer but those refusals; most then fail validation or find no such object).

The project gates are swept again in every other project status, where a member's role may
allow what the status refuses (409 `project-status`), and among the callers is a member scoped
to one site. A third sweep calls every project operation with the real IDs of another
site's objects, a derived asset behind a submitted annotation among them: the site-scoped
member must reach none of them and see none of their IDs, and another annotator must not be
able to break them (review findings M7 and M10).

A last sweep sends every unsafe operation from a foreign origin and without one: only the
processor API (bearer tokens, no cookies) is exempt from the ``Origin`` check.

WebSocket routes (interactive sessions) are not in the OpenAPI document: they have their
own table, ``WEBSOCKET_GATES``, checked against the app's routes and swept by every actor.
"""

import os
import uuid
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from enum import Enum
from typing import Any

import httpx2
import pytest
from asgi_ws import Socket, member_headers
from conftest import ClientFactory, CodeReader, NewProject, create_user
from fastapi import FastAPI
from fastapi.routing import APIWebSocketRoute
from signing import b64
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401
from test_data import (
    _bucket_configured,  # noqa: F401 (a session fixture)
    asset_body,
    container_length,
    data,  # noqa: F401 (a fixture)
    meta,
)

from ygg_api.annotations.models import Annotation, AnnotationStatus
from ygg_api.auth.models import AccountTier, KeySlot, SignInMethod, User
from ygg_api.auth.models import Session as SessionRow
from ygg_api.data.models import Asset, EncryptedRow, Patient, Series, Study
from ygg_api.projects.authz import (
    HELD_BACK,
    STATUS_ALLOWS,
    VISITOR_STATUSES,
    Flag,
    Permission,
    Role,
    permissions_of,
)
from ygg_api.projects.models import Membership, MembershipState, Project, ProjectStatus, Site

P = Permission


class Gate(Enum):
    PUBLIC = "public"
    """No session needed (sign-in, health, the request form)."""
    REFRESH = "refresh"
    """The refresh cookie, nothing else."""
    USER = "user"
    """Any session (`CurrentAuth`) of an active account."""
    PASSKEY_SESSION = "passkey-session"
    """A session opened with a passkey (deleting passkeys, review finding G2-L5); an
    emailed code's gets 403 `passkey-session-required`."""
    CO_MEMBER = "co-member"
    """A session that shares a project with the user named in the path, where one of the
    two is active: invitees and members awaiting their key see the members (architecture §7)."""
    INVITEE = "invitee"
    """A session whose membership of the project in the path waits on keys (`invited` or
    `awaiting_key`); everyone else gets 404 (the invitation log, review finding G2-H1)."""
    SUPERADMIN = "superadmin"
    """A superadmin's session, by passkey or email code (`Superadmin`)."""
    PROCESSOR = "processor"
    """A processor's bearer token for the processor named in the path; cookies never count."""
    PROCESSOR_CLAIM = "processor-claim"
    """A processor's signed claim in the body (specs/ygg1 §6.6) is the only credential: no
    session or token counts, so every actor gets past the gate and is refused by the claim."""
    INSTANCE_WORKER = "instance-worker"
    """The hosting server's export worker's instance token (`YGG_EXPORT_WORKER_TOKEN`);
    cookies never count."""


ASSET_WRITERS = frozenset({P.DATA_UPLOAD, P.ANNOTATIONS_WRITE})
"""Any of these permissions."""

type GateSpec = Gate | Permission | frozenset[Permission]

GATES: dict[str, GateSpec] = {
    # Instance administration (spec §13).
    "admin_list_instance_chain": Gate.SUPERADMIN,
    "admin_export_chain": Gate.SUPERADMIN,
    "admin_instance_health": Gate.SUPERADMIN,
    "admin_list_requests": Gate.SUPERADMIN,
    "admin_get_request": Gate.SUPERADMIN,
    "admin_approve_request": Gate.SUPERADMIN,
    "admin_ask_for_details": Gate.SUPERADMIN,
    "admin_decline_request": Gate.SUPERADMIN,
    # Feedback from the Help menu: any account sends it, superadmins read and close it.
    "feedback_submit_feedback": Gate.USER,
    "admin_list_feedback": Gate.SUPERADMIN,
    "admin_update_feedback": Gate.SUPERADMIN,
    "admin_get_installation_settings": Gate.SUPERADMIN,
    "admin_apply_llm_setting": Gate.SUPERADMIN,
    "admin_reset_llm_setting": Gate.SUPERADMIN,
    "admin_undo_llm_setting": Gate.SUPERADMIN,
    "admin_test_llm_setting": Gate.SUPERADMIN,
    "admin_apply_dictation_setting": Gate.SUPERADMIN,
    "admin_undo_dictation_setting": Gate.SUPERADMIN,
    "admin_list_admin_projects": Gate.SUPERADMIN,
    "admin_create_project": Gate.SUPERADMIN,
    "admin_delete_project": Gate.SUPERADMIN,
    "admin_get_admin_project": Gate.SUPERADMIN,
    "admin_list_project_chain": Gate.SUPERADMIN,
    "admin_update_quotas": Gate.SUPERADMIN,
    "admin_change_status": Gate.SUPERADMIN,
    "admin_appoint_admin": Gate.SUPERADMIN,
    "admin_confirm_admin": Gate.SUPERADMIN,
    # The notices the terms promise.
    "admin_send_end_notice": Gate.SUPERADMIN,
    "admin_send_terms_notice": Gate.SUPERADMIN,
    "admin_list_users": Gate.SUPERADMIN,
    "admin_list_catalog": Gate.SUPERADMIN,
    "admin_add_catalog_entry": Gate.SUPERADMIN,
    "admin_update_catalog_entry": Gate.SUPERADMIN,
    "admin_withdraw_catalog_entry": Gate.SUPERADMIN,
    "admin_delete_catalog_entry": Gate.SUPERADMIN,
    "catalog_list_offered": Gate.USER,
    # The LLM assistant (architecture §40): whether it is on, for anyone signed in; turns of
    # the manifest's purposes (project definition, its only use) for those who edit it (each
    # answers 404 while off).
    "llm_get_assistant": Gate.USER,
    "llm_describe_turn": P.MANIFEST_EDIT,
    "llm_texts_turn": P.MANIFEST_EDIT,
    "llm_guide_turn": P.MANIFEST_EDIT,
    # The plugin catalog: enabled plugins and their modules are public.
    "admin_list_plugins": Gate.SUPERADMIN,
    "admin_add_plugin": Gate.SUPERADMIN,
    "admin_enable_plugin": Gate.SUPERADMIN,
    "admin_disable_plugin": Gate.SUPERADMIN,
    "admin_remove_plugin": Gate.SUPERADMIN,
    "admin_list_removed_plugins": Gate.SUPERADMIN,
    "plugins_list_installed": Gate.PUBLIC,
    "plugins_get_module": Gate.PUBLIC,
    "plugins_get_file": Gate.PUBLIC,
    "admin_get_user": Gate.SUPERADMIN,
    "admin_reset_user_identity": Gate.SUPERADMIN,
    "admin_change_user_status": Gate.SUPERADMIN,
    "admin_delete_user": Gate.SUPERADMIN,
    "admin_change_superadmin": Gate.SUPERADMIN,
    "admin_change_project_creation": Gate.SUPERADMIN,
    # With a step-up in the body.
    "admin_reset_user_second_step": Gate.SUPERADMIN,
    "admin_confirm_user_second_step": Gate.SUPERADMIN,
    "admin_revoke_user_sign_ins": Gate.SUPERADMIN,
    "admin_remove_user_passkey": Gate.SUPERADMIN,
    "admin_get_console_settings": Gate.SUPERADMIN,
    "admin_change_console_settings": Gate.SUPERADMIN,
    "admin_mark_requests_seen": Gate.SUPERADMIN,
    "admin_list_maintenance": Gate.SUPERADMIN,
    "admin_schedule_maintenance": Gate.SUPERADMIN,
    "admin_reschedule_maintenance": Gate.SUPERADMIN,
    "admin_cancel_maintenance": Gate.SUPERADMIN,
    "admin_end_maintenance": Gate.SUPERADMIN,
    "admin_get_activity": Gate.SUPERADMIN,
    # Authentication.
    "auth_logout": Gate.PUBLIC,
    "auth_request_code": Gate.PUBLIC,
    "auth_verify_code": Gate.PUBLIC,
    "auth_sign_up_challenge": Gate.PUBLIC,
    "auth_start_passkey_sign_in": Gate.PUBLIC,
    "auth_finish_passkey_sign_in": Gate.PUBLIC,
    # The token from the emailed code, or from the "new browser" email, is the credential.
    "auth_pass_second_step": Gate.PUBLIC,
    "auth_sign_out_new_browser": Gate.PUBLIC,
    "auth_refresh": Gate.REFRESH,
    "health_live": Gate.PUBLIC,
    "health_ready": Gate.PUBLIC,
    "requests_instance_info": Gate.PUBLIC,
    "requests_maintenance_status": Gate.PUBLIC,
    "requests_submit_request": Gate.PUBLIC,
    # The account itself.
    "me_get_me": Gate.USER,
    # Home's "Needs you" across the caller's own memberships, each figure by role.
    "me_list_needs": Gate.USER,
    # Who waits for the project key where the caller manages members (filtered inside).
    "me_list_admissions": Gate.USER,
    "me_list_passkeys": Gate.USER,
    "me_start_passkey_registration": Gate.USER,
    "me_register_passkey": Gate.USER,
    "me_start_passkey_confirmation": Gate.USER,
    "me_delete_passkey": Gate.PASSKEY_SESSION,
    "me_rename_passkey": Gate.USER,
    # The account's own second sign-in step; changes of one that is on need it passed again.
    "me_get_second_step": Gate.USER,
    "me_start_authenticator": Gate.USER,
    "me_set_authenticator": Gate.USER,
    "me_use_passkeys": Gate.USER,
    "me_renew_recovery_codes": Gate.USER,
    "me_confirm": Gate.USER,
    "me_prove_second_step": Gate.USER,
    "me_turn_off_mine": Gate.USER,
    "me_list_my_invitations": Gate.USER,
    "me_invitation_log": Gate.INVITEE,
    "me_get_keys": Gate.USER,
    "me_put_keys": Gate.USER,
    "me_start_over": Gate.USER,
    # Device approval: within the account only; the steps check the sessions.
    "me_create_approval": Gate.USER,
    "me_lookup_approval": Gate.USER,
    "me_get_approval": Gate.USER,
    "me_send_nonce": Gate.USER,
    "me_reveal_key": Gate.USER,
    "me_approve": Gate.USER,
    "me_cancel_approval": Gate.USER,
    "me_list_sessions": Gate.USER,
    # The caller's own session; the slot must be one of the account's device slots.
    "me_link_device_slot": Gate.USER,
    "me_revoke_session": Gate.USER,
    "me_sign_out_others": Gate.USER,
    "me_get_guides": Gate.USER,
    "me_change_guides": Gate.USER,
    "me_set_locale": Gate.USER,
    "me_dismiss_maintenance": Gate.USER,
    "me_set_profile": Gate.USER,
    "me_accept_terms": Gate.USER,
    "projects_list_projects": Gate.USER,
    # Any account reaches it; one a superadmin did not allow is refused by the route itself
    # (403 `not-allowed-to-create`, owner, 19 Dec 2026).
    "projects_create_own_project": Gate.USER,
    "users_get_public_keys": Gate.CO_MEMBER,
    # The processor API (specs/processor/api-v1.md).
    "processor_claim_registrations": Gate.PROCESSOR_CLAIM,
    # Pairing codes (architecture §12): the code is the credential to enter once (rate-limited
    # wrong guesses), then a claim signed with the keys sent with it.
    "processor_redeem_pairing": Gate.PUBLIC,
    "processor_collect_pairing": Gate.PROCESSOR_CLAIM,
    "processor_get_context": Gate.PROCESSOR,
    "processor_get_log": Gate.PROCESSOR,
    "processor_claim": Gate.PROCESSOR,
    "processor_heartbeat": Gate.PROCESSOR,
    "processor_complete": Gate.PROCESSOR,
    "processor_fail": Gate.PROCESSOR,
    "processor_post_logs": Gate.PROCESSOR,
    "processor_post_results": Gate.PROCESSOR,
    "processor_create_series": Gate.PROCESSOR,
    "processor_request_uploads": Gate.PROCESSOR,
    "processor_complete_uploads": Gate.PROCESSOR,
    # The export worker API (specs/export/api-v1.md): an export worker's token.
    "processor_claim_export": Gate.PROCESSOR,
    "processor_list_export_inputs": Gate.PROCESSOR,
    "processor_get_export_manifest": Gate.PROCESSOR,
    "processor_heartbeat_export": Gate.PROCESSOR,
    "processor_fail_export": Gate.PROCESSOR,
    "processor_request_part_url": Gate.PROCESSOR,
    "processor_complete_part": Gate.PROCESSOR,
    "processor_abort_part": Gate.PROCESSOR,
    "processor_complete_export": Gate.PROCESSOR,
    "processor_list_purges": Gate.PROCESSOR,
    "processor_confirm_purge": Gate.PROCESSOR,
    # The hosting server's export worker: its instance token; members read its keys.
    "processor_announce_export_worker": Gate.INSTANCE_WORKER,
    "processor_claim_bundled_export": Gate.INSTANCE_WORKER,
    "exports_get_bundled_worker": Gate.USER,
    # Export links (`/x/<token>`): anyone holding one, no session (the token is the credential).
    "links_open_link": Gate.PUBLIC,
    "links_open_part": Gate.PUBLIC,
    "links_open_named_part": Gate.PUBLIC,
    # Projects (spec §2): the permission a member needs.
    "projects_get_project": P.PROJECT_READ,
    "projects_update_project": P.MANIFEST_EDIT,
    "projects_list_log": P.PROJECT_READ,
    "projects_post_genesis": P.MEMBERS_MANAGE,
    # Who did what and when, for admins only (owner decision on audit SEC-15).
    "projects_list_project_events": P.AUDIT_READ,
    "projects_declare": P.MANIFEST_EDIT,
    "projects_list_manifests": P.PROJECT_READ,
    "projects_get_manifest": P.PROJECT_READ,
    "projects_publish_manifest": P.MANIFEST_EDIT,
    "projects_check_manifest": P.MANIFEST_EDIT,
    "projects_list_sites": P.PROJECT_READ,
    "projects_create_site": P.MANIFEST_EDIT,
    "projects_update_site": P.MANIFEST_EDIT,
    "projects_delete_site": P.MANIFEST_EDIT,
    # Admins and uploaders (the de-identification key), by role: an admin of a read-only or
    # archived project still reads them (owner, 21 November 2026).
    "projects_list_secrets": frozenset({P.MANIFEST_EDIT, P.DATA_UPLOAD}),
    # The setup draft: admins only (sealed for them, never sent to members).
    "projects_get_setup_draft": P.MANIFEST_EDIT,
    "projects_put_setup_draft": P.MANIFEST_EDIT,
    "projects_delete_setup_draft": P.MANIFEST_EDIT,
    "projects_create_secret": P.MANIFEST_EDIT,
    "projects_put_secret": P.MANIFEST_EDIT,
    "members_list_admins": P.PROJECT_READ,
    "members_list_members": P.USAGE_READ,
    "members_invite": P.MEMBERS_MANAGE,
    "members_admit": P.MEMBERS_MANAGE,
    "members_confirm_admin_step": P.MEMBERS_MANAGE,
    "members_change_role": P.MEMBERS_MANAGE,
    "members_update_member": P.MEMBERS_MANAGE,
    "members_remove": P.MEMBERS_MANAGE,
    "keys_get_wrap": P.DATA_READ,
    "keys_post_epoch": P.MEMBERS_MANAGE,
    "keys_get_escrow_key": P.USAGE_READ,
    "keys_make_open": P.MEMBERS_MANAGE,
    "keys_name_escrow_signer": P.MEMBERS_MANAGE,
    # Records only an admin's keys can sign, in an archived project too.
    "keys_make_server_admin": P.USAGE_READ,
    # Demo projects (spec §9): the flag, a visitor's key, requests to join.
    "projects_set_demo": P.MEMBERS_MANAGE,
    "projects_set_public_tasks": P.MEMBERS_MANAGE,
    "projects_visit": P.DATA_READ,
    "projects_request_to_join": P.PROJECT_READ,
    "projects_list_join_requests": P.MEMBERS_MANAGE,
    "projects_dismiss_join_request": P.MEMBERS_MANAGE,
    "data_list_patients": P.DATA_READ,
    "data_get_patient": P.DATA_READ,
    "data_create_patient": P.DATA_UPLOAD,
    "data_update_patient": P.DATA_UPLOAD,
    "data_delete_patient": P.DATA_UPLOAD,
    "data_list_studies": P.DATA_READ,
    "data_get_study": P.DATA_READ,
    "data_create_study": P.DATA_UPLOAD,
    "data_update_study": P.DATA_UPLOAD,
    "data_delete_study": P.DATA_UPLOAD,
    "data_list_series": P.DATA_READ,
    "data_get_series": P.DATA_READ,
    "data_create_series": P.DATA_UPLOAD,
    "data_update_series": P.DATA_UPLOAD,
    "data_delete_series": P.DATA_UPLOAD,
    # Recording that the caller's client started a derived series' on-upload jobs (§39).
    "data_chain_series": P.JOBS_RUN,
    "data_list_assets": P.DATA_READ,
    "data_get_asset": P.DATA_READ,
    "data_download_assets": P.DATA_READ,
    # Source slots need data.upload (derived ones annotations.write; the sample body asks for a
    # source asset). Completing and deleting need either, then the one the asset's role names:
    # with no such asset, the sweep sees the first gate only (test_data covers the second).
    "data_request_slots": P.DATA_UPLOAD,
    "data_complete_asset": ASSET_WRITERS,
    "data_delete_asset": ASSET_WRITERS,
    "annotations_list_annotations": P.DATA_READ,
    "annotations_get_annotation": P.DATA_READ,
    "annotations_publish": P.MEMBERS_MANAGE,
    "annotations_list_dismissed": P.ANNOTATIONS_WRITE,
    "annotations_dismissal_counts": P.USAGE_READ,
    "annotations_dismiss": P.ANNOTATIONS_WRITE,
    "annotations_bring_back": P.ANNOTATIONS_WRITE,
    "annotations_list_revisions": P.DATA_READ,
    "annotations_get_progress": P.DATA_READ,
    "annotations_get_annotation_activity": P.DATA_READ,
    "annotations_get_next": P.ANNOTATIONS_WRITE,
    "annotations_get_stages": P.ANNOTATIONS_WRITE,
    # The caller's own work status (their annotations, open queue work, assignments).
    "annotations_get_work": P.ANNOTATIONS_WRITE,
    "annotations_create_annotation": P.ANNOTATIONS_WRITE,
    "annotations_supersede": P.ANNOTATIONS_IMPORT,
    "annotations_remove_import": P.ANNOTATIONS_IMPORT,
    "annotations_revise_annotation": P.ANNOTATIONS_WRITE,
    "annotations_delete_annotation": P.ANNOTATIONS_WRITE,
    "annotations_undelete_annotation": P.ANNOTATIONS_WRITE,
    "annotations_set_status": P.ANNOTATIONS_WRITE,
    # Annotation sessions: the caller's own (another member's answers 404 past the gate).
    "annotations_start_session": P.ANNOTATIONS_WRITE,
    "annotations_heartbeat_session": P.ANNOTATIONS_WRITE,
    "annotations_end_session": P.ANNOTATIONS_WRITE,
    "annotations_discard_session": P.ANNOTATIONS_WRITE,
    "annotations_store_log_batch": P.ANNOTATIONS_WRITE,
    "annotations_list_log_batches": P.DATA_EXPORT,
    "annotations_read_log_batches": P.DATA_EXPORT,
    # A member's own batches only (their effort on the statistics page).
    "annotations_read_my_log_batches": P.ANNOTATIONS_WRITE,
    # An item's session history: readers see their own sessions, admins and viewers everyone's.
    "annotations_list_sessions": P.DATA_READ,
    # Task assignments: members read them; admins set them, as part of the manifest.
    "annotations_list_assignments": P.PROJECT_READ,
    # Item splits: how split tasks share their items among annotators (brought up to date first).
    "annotations_list_splits": P.PROJECT_READ,
    "annotations_set_assignment": P.MANIFEST_EDIT,
    "processors_list_processors": P.PROJECT_READ,
    "processors_list_proposal_runs": P.PROCESSORS_MANAGE,
    "processors_offer_proposal_run": P.PROCESSORS_MANAGE,
    "processors_get_processor": P.PROJECT_READ,
    # Targets an automatic processor reading annotations can now run on (stacked processors).
    "processors_ready_targets": P.JOBS_RUN,
    "processors_register": P.PROCESSORS_MANAGE,
    # The pipeline (YGG1 1.14): members read it, as the manifest; admins publish it.
    "processors_list_pipelines": P.PROJECT_READ,
    "processors_get_pipeline": P.PROJECT_READ,
    "processors_publish_pipeline": P.PROCESSORS_MANAGE,
    "processors_rotate_token": P.PROCESSORS_MANAGE,
    "processors_revoke_token": P.PROCESSORS_MANAGE,
    "processors_wrap_key": P.PROCESSORS_MANAGE,
    # Pairing codes for processors and export workers another institution runs; an export
    # worker's also needs data.export, checked on the pairing's kind.
    "processors_create_pairing": P.PROCESSORS_MANAGE,
    "processors_list_pairings": P.PROCESSORS_MANAGE,
    "processors_get_pairing": P.PROCESSORS_MANAGE,
    "processors_complete_pairing": P.PROCESSORS_MANAGE,
    "processors_cancel_pairing": P.PROCESSORS_MANAGE,
    # Members see the project's jobs (site-scoped); cancelling is the creator's or an admin's,
    # decided on the job row.
    "jobs_list_jobs": P.PROJECT_READ,
    "jobs_get_job": P.PROJECT_READ,
    "jobs_list_job_logs": P.PROJECT_READ,
    "jobs_cancel_job": P.PROJECT_READ,
    "jobs_create_job": P.JOBS_RUN,
    # Exports (spec §14, architecture §18): admins only, in active, read-only and archived
    # projects. Managing export workers also needs the role's processors.manage, which every
    # holder of data.export has.
    "exports_register_export_worker": P.DATA_EXPORT,
    "exports_list_export_workers": P.DATA_EXPORT,
    "exports_get_export_worker": P.DATA_EXPORT,
    "exports_rotate_export_worker_token": P.DATA_EXPORT,
    "exports_revoke_export_worker_token": P.DATA_EXPORT,
    "snapshots_create_snapshot": P.DATA_EXPORT,
    "snapshots_add_entries": P.DATA_EXPORT,
    "snapshots_seal_snapshot": P.DATA_EXPORT,
    "snapshots_list_snapshots": P.DATA_EXPORT,
    "snapshots_get_snapshot": P.DATA_EXPORT,
    "snapshots_list_entries": P.DATA_EXPORT,
    "snapshots_list_snapshot_annotations": P.DATA_EXPORT,
    "snapshots_delete_snapshot": P.DATA_EXPORT,
    "exports_create_export": P.DATA_EXPORT,
    "exports_list_exports": P.DATA_EXPORT,
    "exports_get_export": P.DATA_EXPORT,
    "exports_add_inputs": P.DATA_EXPORT,
    "exports_start_export": P.DATA_EXPORT,
    "exports_cancel_export": P.DATA_EXPORT,
    "exports_set_link": P.DATA_EXPORT,
    "exports_revoke_export": P.DATA_EXPORT,
}

VISITOR_OPS = frozenset(
    {
        "projects_get_project",
        "projects_list_manifests",
        "projects_get_manifest",
        "projects_list_sites",
        "projects_visit",
        "projects_request_to_join",
        "data_list_patients",
        "data_get_patient",
        "data_list_studies",
        "data_get_study",
        "data_list_series",
        "data_get_series",
        "data_list_assets",
        "data_get_asset",
        "data_download_assets",
        "annotations_list_annotations",
        "annotations_get_annotation",
    }
)
"""The project operations a demo account visiting a demo project gets past (spec §9): reads of
the project and its images, what it publishes of its annotations, its key and asking to join.
Every other one answers it 404, the log (invitees' emails) included. The swept project is a demo
project."""

# Bodies for operations whose handler picks the permission from the body: without one, every
# caller would fail validation before the gate.
SAMPLE_BODIES: dict[str, Callable[[], Any]] = {
    "data_request_slots": lambda: {
        "assets": [
            {
                "id": str(uuid.uuid7()),
                "seriesId": str(uuid.uuid7()),
                "role": "source",
                "size": 1024,
                "sha256": "A" * 43 + "=",
                "encMeta": {"enc": "A" * 64, "epoch": 1, "keyMode": "derived", "revision": 0},
            }
        ]
    },
    "annotations_set_status": lambda: {"status": "submitted", "revision": 1},
    "annotations_remove_import": lambda: {"dataset": "Ground truth", "dryRun": True},
    "annotations_supersede": lambda: {
        "processor": "threshold",
        "dataset": "Ground truth",
        "targets": [str(uuid.uuid7())],
        "dryRun": True,
    },
}

UNSAFE = frozenset({"post", "put", "patch", "delete"})
NO_SUCH_PROJECT = "No such project."


@dataclass
class Actor:
    name: str
    client: httpx2.AsyncClient
    permissions: frozenset[Permission] = frozenset()
    member: bool = False
    """An active member of the swept project."""
    pending: bool = False
    """Invited, or waiting for the key."""
    session: bool = True
    """Signed in (any session)."""
    superadmin: bool = False
    passkey: bool = False
    """Signed in with a passkey."""
    visitor: bool = False
    """A demo account, not a member, visiting the swept (demo) project."""


@dataclass
class Bench:
    project_id: uuid.UUID
    co_member_id: uuid.UUID
    actors: list[Actor] = field(default_factory=list)


@dataclass(frozen=True)
class Operation:
    id: str
    method: str
    path: str
    body: bool


def operations(app: FastAPI) -> list[Operation]:
    found = []
    for path, items in app.openapi()["paths"].items():
        for method, op in items.items():
            found.append(Operation(op["operationId"], method, path, "requestBody" in op))
    return found


def url_of(op: Operation, bench: Bench) -> str:
    values: dict[str, str] = {"project_id": str(bench.project_id), "name": "deid-uid"}
    if op.id == "users_get_public_keys":
        values["user_id"] = str(bench.co_member_id)
    path = op.path
    while "{" in path:
        start = path.index("{")
        end = path.index("}", start)
        name = path[start + 1 : end]
        value = values.get(name, "1" if name == "version" else str(uuid.uuid7()))
        path = path[:start] + value + path[end + 1 :]
    return path


async def call(client: httpx2.AsyncClient, op: Operation, url: str, **kwargs: Any) -> Any:
    body = SAMPLE_BODIES[op.id]() if op.id in SAMPLE_BODIES else {}
    if op.body:
        kwargs["json"] = body
    return await client.request(op.method.upper(), url, **kwargs)


FIRST_CHECKED: dict[str, Permission] = {
    # The asset writes lock the project with data.read (role, then status) before they look at
    # the writer permissions, and at the asset role's own permission once they found the asset.
    "data_complete_asset": P.DATA_READ,
    "data_delete_asset": P.DATA_READ,
    # The secrets need data.read (role, then status), then an admin's or uploader's role.
    "projects_list_secrets": P.DATA_READ,
}
"""Operations that check another permission, role and status, before their gate."""

UNSIGNED_PROCESSOR_ROUTES = frozenset(
    {"processor_claim_registrations", "processor_redeem_pairing", "processor_collect_pairing"}
)
"""Processor routes whose credential is in the body (a claim, a pairing code), not a token."""

PROJECT_STATUS = "urn:ygg:problem:project-status"


def refusal(
    op: Operation, gate: GateSpec, actor: Actor, status: ProjectStatus = ProjectStatus.ACTIVE
) -> int | None:
    """The status ``actor`` must be refused with, or None when it must get past the gate.

    A member whose role holds the permission is refused with 409 `project-status` when the
    project's status does not allow it (architecture §7)."""
    if gate in (Gate.PUBLIC, Gate.PROCESSOR_CLAIM):
        return None
    if gate in (Gate.PROCESSOR, Gate.INSTANCE_WORKER):
        return 401  # Cookies never authenticate a processor; no actor holds this one's token.
    if not actor.session:
        return 401
    if gate is Gate.REFRESH:
        return None
    if gate is Gate.USER:
        return None
    if gate is Gate.PASSKEY_SESSION:
        return None if actor.passkey else 403
    if gate is Gate.SUPERADMIN:
        return None if actor.superadmin else 403
    if gate is Gate.CO_MEMBER:
        return None if actor.member or actor.pending else 404
    if gate is Gate.INVITEE:
        return None if actor.pending else 404
    if actor.visitor:
        return None if op.id in VISITOR_OPS and status in VISITOR_STATUSES else 404
    if not actor.member:
        return 404
    needed = gate if isinstance(gate, frozenset) else frozenset({gate})
    allows = STATUS_ALLOWS[status]
    if (first := FIRST_CHECKED.get(op.id)) is not None:
        if first not in actor.permissions:
            return 403
        if first not in allows:
            return 409
        return None if needed & actor.permissions else 403
    held = needed & actor.permissions
    if not held:
        return 403
    return None if held & allows else 409


def problem(response: Any) -> str:
    try:
        return str(response.json().get("type", ""))
    except ValueError:
        return ""


def check(
    op: Operation,
    gate: GateSpec,
    actor: Actor,
    response: Any,
    status: ProjectStatus = ProjectStatus.ACTIVE,
) -> str | None:
    """None when the answer fits the gate, else what went wrong."""
    expected = refusal(op, gate, actor, status)
    code = response.status_code
    label = f"{op.method.upper()} {op.id} as {actor.name} ({status.value}): {code} "
    label += response.text[:400]
    if code >= 500:
        return f"server error: {label}"
    is_project_404 = code == 404 and response.json().get("detail") == NO_SUCH_PROJECT
    if expected is None:
        if code == 401 and gate is not Gate.REFRESH and actor.session:
            return f"refused a signed-in caller: {label}"
        if code in (403, 409) and problem(response) in {
            "urn:ygg:problem:forbidden",
            PROJECT_STATUS,
        }:
            return f"refused an allowed caller: {label}"
        if is_project_404 and not isinstance(gate, Gate):
            return f"hid the project from a member: {label}"
        return None
    if code != expected:
        return f"expected {expected}: {label}"
    if expected == 404 and not isinstance(gate, Gate) and not is_project_404:
        return f"expected 'no such project': {label}"
    if expected == 409 and problem(response) != PROJECT_STATUS:
        return f"expected 'project-status': {label}"
    return None


async def _session(
    make_client: ClientFactory,
    stack: AsyncExitStack,
    queued_code: CodeReader,
    email: str,
    ip: str,
) -> httpx2.AsyncClient:
    http = await stack.enter_async_context(make_client(ip=ip))
    asked = await http.post("/v1/auth/otp", json={"email": email, "purpose": "sign-in"})
    assert asked.status_code == 202, asked.text
    verified = await http.post(
        "/v1/auth/otp/verify",
        json={"email": email, "purpose": "sign-in", "code": await queued_code(email)},
    )
    assert verified.status_code == 200, verified.text
    return http


@pytest.fixture
async def bench(
    new_project: NewProject,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: async_sessionmaker[AsyncSession],
    superadmin: httpx2.AsyncClient,
) -> AsyncIterator[Bench]:
    setup = await new_project()
    async with sessionmaker() as db:
        project = await db.get_one(Project, setup.id)
        project.status = ProjectStatus.ACTIVE
        # A demo project, so that a demo account visits it (the flags only: no escrow).
        project.open = True
        project.demo = True
        # `give_identity` sets a stand-in bundle; a real one always has a slot.
        db.add(KeySlot(user_id=setup.admin_id, id=uuid.uuid7(), kind="device", wrapped=b"w"))
        await db.commit()
    bench = Bench(setup.id, setup.admin_id)
    bench.actors.append(Actor("admin", setup.admin, permissions_of(Role.ADMIN, set()), member=True))
    async with sessionmaker() as db:
        site = Site(id=uuid.uuid7(), project_id=setup.id, name="Bologna")
        db.add(site)
        await db.commit()
    members: list[tuple[str, Role, set[Flag], MembershipState | None, uuid.UUID | None]] = [
        ("annotator", Role.ANNOTATOR, set(), MembershipState.ACTIVE, None),
        ("annotator+flags", Role.ANNOTATOR, set(Flag), MembershipState.ACTIVE, None),
        # Scoped to one site: the gates are the same, the rows it reaches are not.
        ("annotator+flags@site", Role.ANNOTATOR, set(Flag), MembershipState.ACTIVE, site.id),
        ("viewer", Role.VIEWER, set(), MembershipState.ACTIVE, None),
        ("invited", Role.ADMIN, set(), MembershipState.INVITED, None),
        ("awaiting-key", Role.ADMIN, set(), MembershipState.AWAITING_KEY, None),
        ("removed", Role.ADMIN, set(), MembershipState.REMOVED, None),
        ("outsider", Role.ADMIN, set(), None, None),
    ]
    async with AsyncExitStack() as stack:
        for index, (name, role, flags, state, site_id) in enumerate(members):
            label = name.replace("+", "-").replace("@", "-")
            email = f"{label}-{uuid.uuid4().hex[:8]}@example.org"
            user = await create_user(sessionmaker, email)
            if state is not None:
                async with sessionmaker() as db:
                    db.add(
                        Membership(
                            project_id=setup.id,
                            user_id=user.id,
                            role=role,
                            state=state,
                            site_id=site_id,
                            **{flag.value: True for flag in flags},
                        )
                    )
                    await db.commit()
            http = await _session(make_client, stack, queued_code, email, f"10.37.0.{index + 1}")
            active = state is MembershipState.ACTIVE
            pending = state in (MembershipState.INVITED, MembershipState.AWAITING_KEY)
            granted = permissions_of(role, flags) if active else frozenset()
            bench.actors.append(Actor(name, http, granted, member=active, pending=pending))

        email = f"demo-{uuid.uuid4().hex[:8]}@example.org"
        await create_user(sessionmaker, email, tier=AccountTier.DEMO)
        http = await _session(make_client, stack, queued_code, email, "10.37.2.1")
        bench.actors.append(Actor("demo-visitor", http, visitor=True))

        bench.actors.append(Actor("superadmin", superadmin, superadmin=True, passkey=True))
        # A superadmin who signed in by email only (owner, 27 Nov 2026: no passkey needed).
        email = f"root-otp-{uuid.uuid4().hex[:8]}@example.org"
        user = await create_user(sessionmaker, email, is_superadmin=True)
        http = await _session(make_client, stack, queued_code, email, "10.37.1.1")
        async with sessionmaker() as db:
            rows = await db.execute(
                update(SessionRow)
                .where(SessionRow.user_id == user.id)
                .values(method=SignInMethod.OTP)
                .returning(SessionRow.id)
            )
            assert rows.all()
            await db.commit()
        bench.actors.append(Actor("superadmin-otp", http, superadmin=True))
        # Admins whose second sign-in step nothing but the mailbox stands behind, their time to set
        # it up over (`auth.assurance.withheld`): none of an admin's powers, here or in the Console.
        email = f"held-back-{uuid.uuid4().hex[:8]}@example.org"
        user = await create_user(sessionmaker, email, is_superadmin=True)
        http = await _session(make_client, stack, queued_code, email, "10.37.1.2")
        async with sessionmaker() as db:
            db.add(
                Membership(
                    project_id=setup.id,
                    user_id=user.id,
                    role=Role.ADMIN,
                    state=MembershipState.ACTIVE,
                )
            )
            await db.execute(
                update(User)
                .where(User.id == user.id)
                .values(
                    second_step_at=datetime.now(UTC),
                    second_step_due=datetime.now(UTC) - timedelta(minutes=1),
                )
            )
            await db.commit()
        bench.actors.append(Actor("held-back", http, HELD_BACK, member=True))
        bench.actors.append(
            Actor("anonymous", await stack.enter_async_context(make_client()), session=False)
        )
        bearer = await stack.enter_async_context(make_client())
        bearer.headers["Authorization"] = "Bearer yggp_" + "A" * 43
        bench.actors.append(Actor("bearer-token", bearer, session=False))
        yield bench


WEBSOCKET_GATES: dict[str, GateSpec] = {
    # Interactive sessions (`specs/processor/api-v1.md` §6): the job's creator only, which
    # the route checks once past the gate (another member's session is 4403, tested in
    # test_sessions.py).
    "/v1/projects/{project_id}/jobs/{job_id}/session": P.JOBS_RUN,
    "/v1/processors/{processor_id}/jobs/{job_id}/session": Gate.PROCESSOR,
}
"""The WebSocket routes, which the OpenAPI document does not list, and their reviewed gates. A
refused socket is accepted, then closed with 4000 plus the HTTP status the gate refuses with."""


def websocket_paths(app: FastAPI) -> set[str]:
    """Every WebSocket route's full path, through the included routers (which FastAPI keeps as
    wrappers holding the original router and the include's prefix)."""

    def walk(routes: Any, prefix: str) -> Iterator[str]:
        for route in routes:
            if isinstance(route, APIWebSocketRoute):
                yield prefix + route.path
            elif (inner := getattr(route, "original_router", None)) is not None:
                context = getattr(route, "include_context", None)
                yield from walk(inner.routes, prefix + (getattr(context, "prefix", "") or ""))

    return set(walk(app.routes, ""))


def test_every_websocket_has_a_gate(app: FastAPI) -> None:
    assert websocket_paths(app) == set(WEBSOCKET_GATES)


async def test_every_websocket_by_every_actor(app: FastAPI, bench: Bench) -> None:
    problems: list[str] = []
    for path, gate in WEBSOCKET_GATES.items():
        op = Operation(path, "get", path, False)
        url = url_of(op, bench)
        for actor in bench.actors:
            headers = {**member_headers(actor.client), **dict(actor.client.headers)}
            async with Socket(app, url, headers) as socket:
                closed = await socket.closing()
            expected = refusal(op, gate, actor)
            # Past the gate, the random job ID is not found.
            wanted = 4404 if expected is None else 4000 + expected
            if closed["code"] != wanted:
                problems.append(f"{path} as {actor.name}: {closed} instead of {wanted}")
    assert problems == [], "\n".join(problems)


def test_every_operation_has_a_gate(app: FastAPI) -> None:
    listed = {op.id for op in operations(app)}
    assert listed - set(GATES) == set(), "operations without a reviewed gate"
    assert set(GATES) - listed == set(), "gates of operations that no longer exist"
    assert set(SAMPLE_BODIES) <= listed


async def test_every_operation_by_every_actor(
    app: FastAPI, bench: Bench, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    problems: list[str] = []
    calls = 0
    # Logging out ends the caller's session: last, and once per actor.
    ops = sorted(operations(app), key=lambda op: op.id == "auth_logout")
    for op in ops:
        gate = GATES[op.id]
        for actor in bench.actors:
            response = await call(actor.client, op, url_of(op, bench))
            calls += 1
            if (found := check(op, gate, actor, response)) is not None:
                problems.append(found)
    assert problems == [], "\n".join(problems)
    assert calls == len(ops) * len(bench.actors)
    # Nothing the sweep sent changed the project's standing.
    async with sessionmaker() as db:
        project = await db.get_one(Project, bench.project_id)
        assert project.status is ProjectStatus.ACTIVE


@pytest.mark.parametrize(
    "status", [status for status in ProjectStatus if status is not ProjectStatus.ACTIVE]
)
async def test_project_gates_in_every_status(
    app: FastAPI,
    bench: Bench,
    sessionmaker: async_sessionmaker[AsyncSession],
    status: ProjectStatus,
) -> None:
    async with sessionmaker() as db:
        resume = ProjectStatus.ACTIVE if status is ProjectStatus.SUSPENDED else None
        await db.execute(
            update(Project)
            .where(Project.id == bench.project_id)
            .values(status=status, resume_status=resume)
        )
        await db.commit()
    problems: list[str] = []
    ops = [op for op in operations(app) if not isinstance(GATES[op.id], Gate)]
    for op in ops:
        for actor in bench.actors:
            response = await call(actor.client, op, url_of(op, bench))
            if (found := check(op, GATES[op.id], actor, response, status)) is not None:
                problems.append(found)
    assert problems == [], "\n".join(problems)
    async with sessionmaker() as db:
        assert (await db.get_one(Project, bench.project_id)).status is status


# --- Another site's objects -----------------------------------------------------------


@dataclass
class World:
    """Objects in site 0 of a `Lab` project, which its site-1 annotator must not reach."""

    lab: Lab
    site: str
    patient: str
    study: str
    series: str
    source: str
    mask: str
    """A labelmap asset another annotator saved, which `labelmap` references."""
    labelmap: str
    finding: str

    @property
    def hidden(self) -> set[str]:
        ids = {self.patient, self.study, self.series, self.source, self.mask}
        return ids | {self.labelmap, self.finding}


async def other_site(lab: Lab) -> World:  # noqa: F811
    tree = await lab.tree(site=0)
    series = tree.series[0]
    source = await lab.asset(series)
    mask = await lab.asset(series, role="derived", http=lab.annotator.http)
    author = lab.annotator.http
    labelmap = await lab.annotate(
        author, "mask", "series", series, assets=[mask], status="submitted"
    )
    finding = await lab.annotate(author, "finding", "series", series, status="submitted")
    return World(
        lab,
        lab.data.sites[0],
        tree.patient,
        tree.studies[0],
        series,
        source,
        mask,
        labelmap["id"],
        finding["id"],
    )


WORLD_BODIES: dict[str, Callable[[World], Any]] = {
    "data_create_patient": lambda w: {"id": w.patient, "siteId": w.site, "encMeta": meta()},
    "data_update_patient": lambda w: {"encMeta": meta()},
    "data_create_study": lambda w: {
        "id": w.study,
        "patientId": w.patient,
        "ordinal": 0,
        "encMeta": meta(),
    },
    "data_update_study": lambda w: {"encMeta": meta()},
    "data_create_series": lambda w: {
        "id": w.series,
        "studyId": w.study,
        "modality": "ct",
        "plugin": "ygg.volume@1",
        "encMeta": meta(),
    },
    "data_update_series": lambda w: {"encMeta": meta()},
    "data_request_slots": lambda w: {
        "assets": [
            asset_body(w.series, os.urandom(container_length(100)), id=w.mask, role="derived")
        ]
    },
    "data_download_assets": lambda w: {"ids": [w.source, w.mask]},
    "annotations_create_annotation": lambda w: w.lab.body("finding", "series", w.series),
    "annotations_remove_import": lambda w: {"dataset": "Ground truth", "dryRun": True},
    "annotations_supersede": lambda w: {
        "processor": "threshold",
        "dataset": "Ground truth",
        "targets": [w.series],
        "dryRun": True,
    },
    "annotations_revise_annotation": lambda w: {
        "revision": 2,
        "task": "mask@2",
        "payload": {"enc": b64(os.urandom(64)), "epoch": 1},
        "assets": [w.mask],
    },
    "annotations_undelete_annotation": lambda w: {
        "revision": 2,
        "task": "mask@2",
        "payload": {"enc": b64(os.urandom(64)), "epoch": 1},
        "assets": [w.mask],
    },
    "annotations_set_status": lambda w: {"status": "submitted", "revision": 1},
    "jobs_create_job": lambda w: {
        "processor": str(uuid.uuid7()),
        "targets": [{"kind": "series", "id": w.series}],
    },
}
"""Bodies naming the other site's objects, for operations that take them in the body."""


def world_urls(op: Operation, world: World) -> list[str]:
    """The operation's URL for each of the other site's objects it can name."""
    values: dict[str, list[str]] = {
        "project_id": [str(world.lab.data.ring.setup.id)],
        "patient_id": [world.patient],
        "study_id": [world.study],
        "series_id": [world.series],
        "asset_id": [world.mask, world.source],
        "annotation_id": [world.labelmap, world.finding],
        "site_id": [world.site],
        "user_id": [str(world.lab.annotator.id)],
        "version": ["2"],
        "name": ["deid-uid"],
    }
    urls = [op.path]
    while "{" in urls[0]:
        start = urls[0].index("{")
        name = urls[0][start + 1 : urls[0].index("}", start)]
        options = values.get(name, [str(uuid.uuid7())])
        urls = [url.replace("{" + name + "}", option, 1) for url in urls for option in options]
    return urls


async def intact(sessionmaker: async_sessionmaker[AsyncSession], world: World) -> list[str]:
    """What changed in the other site's objects, if anything."""
    broken: list[str] = []
    async with sessionmaker() as db:
        rows: list[tuple[type[EncryptedRow], str]] = [
            (Patient, world.patient),
            (Study, world.study),
            (Series, world.series),
            (Asset, world.source),
            (Asset, world.mask),
        ]
        for model, row_id in rows:
            row: EncryptedRow = await db.get_one(model, uuid.UUID(row_id))
            if row.deleted_at is not None:
                broken.append(f"{model.__name__} {row_id} deleted")
        for annotation_id in (world.labelmap, world.finding):
            annotation = await db.scalar(
                select(Annotation).where(Annotation.id == uuid.UUID(annotation_id))
            )
            assert annotation is not None
            if (annotation.deleted_at, annotation.status, annotation.revision) != (
                None,
                AnnotationStatus.SUBMITTED,
                1,
            ):
                broken.append(f"annotation {annotation_id} changed")
    return broken


async def test_other_sites_objects_stay_out_of_reach(
    app: FastAPI,
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    world = await other_site(lab)
    # The site-1 member may upload and run processors too: every data permission, one site.
    flagged = await lab.admin.patch(
        f"{lab.url}/members/{lab.scoped.id}",
        json={"flags": {"canUpload": True, "canRunProcessors": True}},
    )
    assert flagged.status_code == 200, flagged.text
    hidden = world.hidden
    problems: list[str] = []
    ops = [op for op in operations(app) if not isinstance(GATES[op.id], Gate)]
    callers = [("site-1 annotator", lab.scoped.http), ("another annotator", lab.other.http)]
    for op in sorted(ops, key=lambda op: op.method == "delete"):
        names_hidden = any(name in op.path for name in ("patient_id", "study_id", "series_id"))
        names_hidden |= any(name in op.path for name in ("asset_id", "annotation_id"))
        names_hidden |= op.id in WORLD_BODIES
        for url in world_urls(op, world):
            for name, http in callers:
                kwargs: dict[str, Any] = {}
                if op.body:
                    body = WORLD_BODIES.get(op.id)
                    kwargs["json"] = body(world) if body is not None else {}
                response = await http.request(op.method.upper(), url, **kwargs)
                label = f"{op.method.upper()} {url} as {name}: {response.status_code}"
                if response.status_code >= 500:
                    problems.append(f"server error: {label} {response.text[:300]}")
                if name != "site-1 annotator":
                    continue
                if names_hidden and response.status_code < 400:
                    problems.append(f"reached another site's object: {label}")
                if leaked := {value for value in hidden if value in response.text}:
                    problems.append(f"showed another site's {sorted(leaked)}: {label}")
    # Nothing either caller sent removed or changed the other site's objects (M7).
    problems.extend(await intact(sessionmaker, world))
    assert problems == [], "\n".join(problems)
    downloads = await lab.admin.post(f"{lab.url}/assets/downloads", json={"ids": [world.mask]})
    assert downloads.status_code == 200, downloads.text


async def test_unsafe_operations_need_the_web_origin(
    app: FastAPI, make_client: ClientFactory, bench: Bench
) -> None:
    problems: list[str] = []
    admin = bench.actors[0]
    async with (
        make_client(origin="https://evil.example") as foreign,
        make_client(origin=None) as bare,
    ):
        # The admin's cookies, sent cross-site (as a forged form or fetch would carry them).
        for client in (foreign, bare):
            client.cookies = admin.client.cookies
        for op in operations(app):
            if op.method not in UNSAFE:
                continue
            for client in (foreign, bare):
                response = await call(client, op, url_of(op, bench))
                expected: tuple[int, str | None]
                if op.id in UNSIGNED_PROCESSOR_ROUTES:
                    expected = (422, None)  # No claim or code: cookies count for nothing.
                elif op.path.startswith(("/v1/processors/", "/v1/export-worker/")):
                    expected = (401, None)
                else:
                    expected = (403, "urn:ygg:problem:origin-not-allowed")
                got = (response.status_code, problem(response) if expected[1] else None)
                if got != expected:
                    origin = client.headers.get("Origin", "no Origin")
                    problems.append(f"{op.id} from {origin}: {response.status_code}")
    assert problems == [], "\n".join(problems)
