"""The database's disk: what is measured, who is warned and how often, and what our own
containers and upgrades may take of it (`deploy/`)."""

import os
import re
import shutil
import stat
import subprocess
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace

import httpx2
import pytest
from fastapi import FastAPI
from pydantic import SecretStr
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_requests_users import mail_to, run_mail_jobs

from ygg_api.auth.sessions import get_app_settings
from ygg_api.instance import alerts, disk
from ygg_api.settings import Settings

DEPLOY = Path(__file__).parents[3] / "deploy"
GIB = 2**30

type Fill = Callable[[float], None]


@pytest.fixture
def measured(settings: Settings, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Settings:
    found = settings.model_copy(update={"database_disk_path": tmp_path})
    for module in (disk, alerts):
        monkeypatch.setattr(module, "get_settings", lambda: found)
    return found


@pytest.fixture
def fill(measured: Settings, monkeypatch: pytest.MonkeyPatch) -> Fill:
    """Make the disk one of 100 GiB with this share free, and 5 GiB more only root may use."""

    def set_free(percent: float) -> None:
        free = int(percent * GIB / 4096)
        used = 100 * GIB // 4096 - free
        reserved = 5 * GIB // 4096
        answer = SimpleNamespace(
            f_frsize=4096,
            f_blocks=used + free + reserved,
            f_bfree=free + reserved,
            f_bavail=free,
        )
        monkeypatch.setattr(disk, "os", SimpleNamespace(statvfs=lambda _: answer))

    del measured
    return set_free


def test_it_measures_as_df_does(measured: Settings, tmp_path: Path) -> None:
    found = disk.measure(measured)
    usage = shutil.disk_usage(tmp_path)
    assert found.status != "unknown"
    assert found.total_bytes == usage.used + usage.free
    assert found.free_bytes == pytest.approx(usage.free, rel=0.01)


def test_unknown_when_it_cannot_tell(settings: Settings, tmp_path: Path) -> None:
    unset = settings.model_copy(update={"database_disk_path": None})
    gone = settings.model_copy(update={"database_disk_path": tmp_path / "missing"})
    assert disk.measure(unset) == disk.measure(gone) == disk.UNKNOWN


async def test_superadmins_get_one_email_per_level_until_the_disk_recovers(
    superadmin: httpx2.AsyncClient, sessionmaker: async_sessionmaker[AsyncSession], fill: Fill
) -> None:
    operator = (await superadmin.get("/v1/me")).json()["email"]
    await mail_to(operator)

    async def subjects(percent: float) -> list[str]:
        fill(percent)
        for _ in range(2):  # Every minute, not once a level.
            await disk.watch_disk(timestamp=0)
        await run_mail_jobs(
            sessionmaker, alerts.alert_superadmins.name, alerts.send_superadmin_alert.name
        )
        return [message["Subject"] for message in await mail_to(operator)]

    assert await subjects(15.5) == []
    assert await subjects(14.9) == ["Disk space is low: 14% free"]
    assert await subjects(16) == []  # Around the threshold: no second email.
    assert await subjects(14) == []
    assert await subjects(6.9) == ["The disk is almost full: 6% free"]
    assert await subjects(10) == []
    assert await subjects(6) == []
    assert await subjects(20) == []  # Recovered: the next time it tells again.
    assert await subjects(5) == ["The disk is almost full: 5% free"]


async def test_the_email_says_what_is_measured_and_is_dropped_if_there_is_room_again(
    superadmin: httpx2.AsyncClient, fill: Fill
) -> None:
    me = (await superadmin.get("/v1/me")).json()
    await mail_to(me["email"])
    fill(12)
    await alerts.send_superadmin_alert(user_id=me["id"], kind="disk")
    [message] = await mail_to(me["email"])
    assert "The disk that holds the database has 12 GiB free of 100 GiB (12%)." in message["Text"]
    assert "/admin/status" in message["Text"]
    fill(40)
    await alerts.send_superadmin_alert(user_id=me["id"], kind="disk")
    assert await mail_to(me["email"]) == []


async def test_the_console_and_the_metrics_report_it(
    superadmin: httpx2.AsyncClient,
    client: httpx2.AsyncClient,
    app: FastAPI,
    measured: Settings,
    fill: Fill,
) -> None:
    token = "m" * 40
    fill(6)
    with_token = measured.model_copy(update={"metrics_token": SecretStr(token)})
    app.dependency_overrides[get_app_settings] = lambda: with_token
    try:
        health = (await superadmin.get("/v1/admin/health")).json()
        scraped = await client.get("/metrics", headers={"Authorization": f"Bearer {token}"})
        assert health["disk"] == {
            "status": "critical",
            "freeBytes": 6 * GIB,
            "totalBytes": 100 * GIB,
        }
        values = dict(re.findall(r"^(ygg_database_disk_\w+) (\S+)$", scraped.text, re.MULTILINE))
        assert float(values["ygg_database_disk_free_bytes"]) == 6 * GIB
        assert float(values["ygg_database_disk_size_bytes"]) == 100 * GIB

        unset = with_token.model_copy(update={"database_disk_path": None})
        app.dependency_overrides[get_app_settings] = lambda: unset
        health = (await superadmin.get("/v1/admin/health")).json()
        scraped = await client.get("/metrics", headers={"Authorization": f"Bearer {token}"})
        assert health["disk"] == {"status": "unknown", "freeBytes": None, "totalBytes": None}
        assert "ygg_database_disk" not in scraped.text
    finally:
        del app.dependency_overrides[get_app_settings]


# --- What we take of the disk ourselves ---------------------------------------------------------


@pytest.mark.parametrize("file", sorted(DEPLOY.glob("compose*.yml")), ids=lambda file: file.name)
def test_every_container_has_a_bounded_log(file: Path) -> None:
    """Docker's own default keeps a container's log without end. A service an overlay only
    changes (no `image`) has compose.yml's."""
    text = file.read_text(encoding="utf-8")
    services = re.search(r"^services:\n((?:[ #].*\n|\n)*)", text, re.MULTILINE)
    assert services is not None
    bounded = re.findall(
        r"logging:(?: &logging)?\n +driver: json-file\n +options:\n"
        r' +max-size: \d+m\n +max-file: "\d+"\n',
        text,
    )
    blocks = re.split(r"^  (?=[\w-]+:\n)", services[1], flags=re.MULTILINE)[1:]
    for block in blocks:
        if re.search(r"^    image:", block, re.MULTILINE):
            assert bounded and re.search(
                r"^    (logging:|<<: \*hardening$)", block, re.MULTILINE
            ), f"{file.name}: {block.splitlines()[0]} has no bounded log"


FAKE_DOCKER = """#!/bin/sh
echo "docker $*" >>"$CALLS"
case "$*" in
"info "*) echo / ;;
*"prune --help") echo "      --max-used-space bytes" ;;
*"ps --status running -q postgres" | *"ps -aq"*) echo c1 ;;
*pg_database_size*) echo 4000000000 ;;
"inspect "*) echo 0 ;;
"images "*) echo 1a2b3c4 ;;
esac
"""
FAKE_DF = """#!/bin/sh
printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x 1 1 %s 1%% /\\n' "$FREE_KB"
"""


@pytest.fixture
def upgrade(tmp_path: Path) -> Callable[[int], tuple[int, str, list[str]]]:
    """Run `deploy/upgrade.sh` in a checkout of its own, with Docker, df and curl played."""
    checkout, tools, calls = tmp_path / "checkout", tmp_path / "bin", tmp_path / "calls"
    (checkout / "deploy").mkdir(parents=True)
    tools.mkdir()
    shutil.copy(DEPLOY / "upgrade.sh", checkout / "deploy" / "upgrade.sh")
    # The version the images are built with.
    (checkout / "apps" / "api").mkdir(parents=True)
    shutil.copy(DEPLOY.parent / "apps" / "api" / "pyproject.toml", checkout / "apps" / "api")
    (checkout / "deploy" / ".env").write_text(
        "YGG_APP_URL=https://app.example.org\nYGG_SITE_URL=https://example.org\n"
        "YGG_S3_URL=https://s3.example.org\nYGG_UPGRADE_REHEARSE=0\n"
    )
    fakes = {
        "docker": FAKE_DOCKER,
        "df": FAKE_DF,
        "curl": "#!/bin/sh\nprintf 200\n",
    }
    for path, script in [
        *((tools / name, body) for name, body in fakes.items()),
        (checkout / "deploy" / "init-env.sh", "#!/bin/sh\n"),
    ]:
        path.write_text(script)
        path.chmod(path.stat().st_mode | stat.S_IXUSR)
    git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.org", "-C", str(checkout)]
    for args in (["init", "-q"], ["add", "deploy/upgrade.sh"], ["commit", "-qm", "release"]):
        subprocess.run([*git, *args], check=True)  # noqa: S603

    def run(free_gb: int) -> tuple[int, str, list[str]]:
        env = {
            **os.environ,
            "PATH": f"{tools}:{os.environ['PATH']}",
            "CALLS": str(calls),
            "FREE_KB": str(free_gb * 10**9 // 1024 + 1),
        }
        calls.write_text("")
        done = subprocess.run(  # noqa: S603
            [str(checkout / "deploy" / "upgrade.sh")],
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        return done.returncode, done.stdout + done.stderr, calls.read_text().splitlines()

    return run


def test_an_upgrade_without_room_does_not_start(
    upgrade: Callable[[int], tuple[int, str, list[str]]],
) -> None:
    # 20 GB for the images and three times the 4 GB database.
    code, output, calls = upgrade(31)
    assert code == 1
    assert "31 GB free, this upgrade needs 32 GB" in output
    assert not any(re.search(r" (build|up|stop|tag|exec .*pg_dump)\b", call) for call in calls)


def test_an_upgrade_keeps_a_bounded_build_cache_and_touches_no_volume(
    upgrade: Callable[[int], tuple[int, str, list[str]]],
) -> None:
    code, output, calls = upgrade(33)
    assert code == 0, output
    assert calls[-1] == "docker builder prune --force --max-used-space 40GB"
    assert not any("volume" in call or "system prune" in call for call in calls)
