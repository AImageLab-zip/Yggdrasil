"""`ygg-processor`: keys, configuration, and a run against the fake API."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import httpx2
import pytest
from fake_api import DESCRIPTOR_BYTES, FakeApi

from yggdrasil_processor import cli
from yggdrasil_processor.keys import ProcessorKeys


def test_keygen_and_public_keys(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    path = tmp_path / "keys.json"
    assert cli.main(["keygen", "--keys", str(path)]) == 0
    printed = json.loads(capsys.readouterr().out)
    assert printed == ProcessorKeys.load(path).public_keys()
    assert cli.main(["keygen", "--keys", str(path)]) == 2
    assert "refusing to overwrite" in capsys.readouterr().err
    assert cli.main(["public-keys", "--keys", str(path)]) == 0
    assert json.loads(capsys.readouterr().out) == printed


def args(**values: object) -> argparse.Namespace:
    names = (
        "url",
        "processor",
        "token_file",
        "keys",
        "descriptor",
        "state",
        "work_dir",
        "wait",
        "root",
        "tofu",
        "claim",
        "idle_exit",
    )
    return argparse.Namespace(**{name: values.get(name) for name in names})


def test_configuration(tmp_path: Path) -> None:
    env = {
        "YGG_PROCESSOR_URL": "https://ygg.example.org/",
        "YGG_PROCESSOR_ID": "0190f8a4-7c1e-7b2a-8f3d-1c2b3a4d5e6f",
        "YGG_PROCESSOR_TOKEN": "yggp_x\n",
        "YGG_PROCESSOR_KEYS": str(tmp_path / "k.json"),
        "YGG_PROCESSOR_ROOT": "ab" * 32,
    }
    config = cli.Config.from_args(args(), env)
    assert (config.url, config.token, config.wait) == ("https://ygg.example.org", "yggp_x", 30)
    assert (config.root, config.tofu) == (bytes([0xAB]) * 32, False)
    assert config.state == tmp_path / "k.trust.json"
    assert config.descriptor == Path("descriptor.json")
    token = tmp_path / "token"
    token.write_text("yggp_file\n")
    flagged = cli.Config.from_args(args(token_file=str(token), url="http://h", wait=0), env)
    assert (flagged.url, flagged.token, flagged.wait) == ("http://h", "yggp_file", 0)
    for missing, message in [
        ("YGG_PROCESSOR_URL", "API URL"),
        ("YGG_PROCESSOR_ID", "processor ID"),
        ("YGG_PROCESSOR_TOKEN", "token"),
    ]:
        partial = {k: v for k, v in env.items() if k != missing}
        with pytest.raises(cli.ConfigError, match=message):
            cli.Config.from_args(args(), partial)
    with pytest.raises(cli.ConfigError, match="0 to 60"):
        cli.Config.from_args(args(wait=61), env)


def test_the_trust_anchor_is_required(tmp_path: Path) -> None:
    """H2: without the project's root, and without an explicit --tofu, nothing starts."""
    env = {
        "YGG_PROCESSOR_URL": "https://ygg.example.org",
        "YGG_PROCESSOR_ID": "0190f8a4-7c1e-7b2a-8f3d-1c2b3a4d5e6f",
        "YGG_PROCESSOR_TOKEN": "yggp_x",
    }
    with pytest.raises(cli.ConfigError, match="root is missing"):
        cli.Config.from_args(args(), env)
    with pytest.raises(cli.ConfigError, match="64 hexadecimal digits"):
        cli.Config.from_args(args(root="abcd"), env)
    with pytest.raises(cli.ConfigError, match="not both"):
        cli.Config.from_args(args(root="00" * 32, tofu=True), env)
    assert cli.Config.from_args(args(tofu=True), env).tofu
    assert cli.Config.from_args(args(), {**env, "YGG_PROCESSOR_TOFU": "1"}).tofu
    assert cli.Config.from_args(args(root="0A" * 32), env).root == bytes([10]) * 32


def test_claim_mode_takes_no_registration(tmp_path: Path) -> None:
    """``--claim`` collects its registrations: no ID, token or root, and each log on first use."""
    env = {"YGG_PROCESSOR_URL": "https://ygg.example.org", "YGG_PROCESSOR_CLAIM": "1"}
    config = cli.Config.from_args(args(state=str(tmp_path / "trust.json")), env)
    assert (config.claim, config.tofu, config.root, config.processor_id) == (True, True, None, "")
    assert config.state.parent == tmp_path
    assert cli.Config.from_args(args(claim=True), {"YGG_PROCESSOR_URL": "https://x.org"}).claim
    for extra in (
        {"YGG_PROCESSOR_ID": "0190f8a4-7c1e-7b2a-8f3d-1c2b3a4d5e6f"},
        {"YGG_PROCESSOR_TOKEN": "yggp_x"},
        {"YGG_PROCESSOR_ROOT": "00" * 32},
    ):
        with pytest.raises(cli.ConfigError, match="--claim"):
            cli.Config.from_args(args(), {**env, **extra})


def test_idle_exit_needs_claim_and_a_time() -> None:
    env = {"YGG_PROCESSOR_URL": "https://ygg.example.org", "YGG_PROCESSOR_CLAIM": "1"}
    assert cli.Config.from_args(args(), env).idle_exit is None
    assert cli.Config.from_args(args(idle_exit=90.0), env).idle_exit == 90
    assert cli.Config.from_args(args(), {**env, "YGG_PROCESSOR_IDLE_EXIT": "600"}).idle_exit == 600
    for bad in ("0", "-1", "soon", "nan", "inf"):
        with pytest.raises(cli.ConfigError, match="--idle-exit"):
            cli.Config.from_args(args(), {**env, "YGG_PROCESSOR_IDLE_EXIT": bad})
    with pytest.raises(cli.ConfigError, match="--claim"):
        cli.Config.from_args(args(idle_exit=90.0), {"YGG_PROCESSOR_URL": "https://x.org"})


def test_load_function() -> None:
    loaded: object = cli.load_function("json:dumps")
    assert loaded is json.dumps
    for spec in ["json", "json:nothing", "no_such_module_here:f"]:
        with pytest.raises(cli.ConfigError):
            cli.load_function(spec)


def test_run_once_against_the_fake(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake = FakeApi()
    keys = tmp_path / "keys.json"
    fake.keys.save(keys)
    descriptor = tmp_path / "descriptor.json"
    descriptor.write_bytes(DESCRIPTOR_BYTES)
    job = fake.add_job(b"payload")
    module = tmp_path / "copy_processor.py"
    module.write_text(
        "def process(job):\n"
        "    (series,) = job.targets_as('series')\n"
        "    text = series.assets[0].read_bytes().decode()\n"
        "    job.add_annotation('note', series, {'text': text})\n"
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    real = httpx2.AsyncClient

    def client(**kwargs: object) -> httpx2.AsyncClient:
        return real(transport=fake.transport(), base_url=str(kwargs["base_url"]))

    monkeypatch.setattr(httpx2, "AsyncClient", client)
    monkeypatch.setenv("YGG_PROCESSOR_TOKEN", fake.token)
    code = cli.main(
        [
            "run",
            "copy_processor:process",
            "--url",
            "https://api.test",
            "--processor",
            fake.processor_id,
            "--keys",
            str(keys),
            "--descriptor",
            str(descriptor),
            "--root",
            fake.root.hex(),
            "--work-dir",
            str(tmp_path),
            "--wait",
            "0",
            "--once",
        ]
    )
    assert code == 0
    assert fake.status[job] == "succeeded"
    (note,) = fake.results
    assert fake.opened(note["id"], note["payload"], "annotation-payload", 1) == {
        "body": {"text": "payload"}
    }
    assert (tmp_path / "keys.trust.json").exists()
    # `check` verifies without claiming.
    assert (
        cli.main(
            [
                "check",
                "--url",
                "https://api.test",
                "--processor",
                fake.processor_id,
                "--keys",
                str(keys),
                "--descriptor",
                str(descriptor),
                "--root",
                fake.root.hex(),
            ]
        )
        == 0
    )
    # A descriptor that is not the registered one is refused (exit 3).
    descriptor.write_text(json.dumps({**json.loads(DESCRIPTOR_BYTES), "name": "x"}))
    assert (
        cli.main(
            [
                "check",
                "--url",
                "https://api.test",
                "--processor",
                fake.processor_id,
                "--keys",
                str(keys),
                "--descriptor",
                str(descriptor),
                "--root",
                fake.root.hex(),
            ]
        )
        == 3
    )
