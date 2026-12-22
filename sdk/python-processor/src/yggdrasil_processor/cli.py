"""``ygg-processor``: generate keys, check a registration, and run a processor function.

Settings come from flags or ``YGG_PROCESSOR_*`` environment variables; the token only from the
environment (``YGG_PROCESSOR_TOKEN``) or a file (``--token-file``), so it stays out of process
listings.

    ygg-processor pair ABCD-2345 --url https://ygg.example.org --descriptor descriptor.json
    ygg-processor keygen --keys processor-keys.json
    ygg-processor public-keys --keys processor-keys.json
    ygg-processor check --url https://ygg.example.org --processor <id> --root <root> …
    ygg-processor run threshold:process --url … --processor <id> --root <root> …
    ygg-processor serve region_grow:handle --url … --processor <id> --root <root> …

``serve`` answers interactive sessions with a handler (``yggdrasil_processor.session``)
instead of running jobs with a function.

``--root`` is the project's root (``YGG_PROCESSOR_ROOT``), the trust anchor the registration
dialog shows; ``--tofu`` instead trusts the log on first use, which a server could exploit.

``pair`` registers a processor that another institution runs with the code a project admin
reads out (``yggdrasil_processor.pairing``): it makes the keys if the keys file does not exist,
sends them with the descriptor, waits for the admin, checks the project's log against the root it
receives, keeps the token in ``<keys>.token`` and prints the ``run`` settings.

``--claim`` (``YGG_PROCESSOR_CLAIM=1``) runs a processor an installation offers in its catalog:
no registration ID, token or root, but every registration that names its keys, collected with
signed claims (``yggdrasil_processor.claiming``), each trusting its project's log on first use.
Its tokens and pinned logs live in the state file's directory.

    ygg-processor run threshold:process --claim --url https://ygg.example.org --keys …

``--idle-exit SECONDS`` (``YGG_PROCESSOR_IDLE_EXIT``) ends such a process, with status 0, once no
registration has had a job or session for that long: for a scheduler that starts it again when
work waits (``yggdrasil_processor.claiming.waiting_work``).
"""

from __future__ import annotations

import argparse
import asyncio
import importlib
import json
import logging
import os
import signal
import stat
import sys
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, cast

import httpx2

from . import __version__
from .claiming import Claimer, Registration
from .client import ApiError
from .keys import KeyFileError, ProcessorKeys
from .pairing import Paired, Pairing, pair, problem_hint
from .runner import MAX_JOBS, MAX_TRANSFERS, ProcessorFunction, Runner
from .session import SessionHandler
from .trust import TrustError, parse_root

__all__ = ["Config", "load_function", "main"]

log = logging.getLogger("yggdrasil_processor")

_ENV = "YGG_PROCESSOR_"


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class Config:
    url: str
    processor_id: str
    token: str
    keys: Path
    descriptor: Path
    state: Path
    work_dir: Path | None
    wait: int
    root: bytes | None = None
    tofu: bool = False
    jobs: int = 1
    transfers: int = 4
    claim: bool = False
    """Collect every registration of the keys (``--claim``) instead of one configured."""
    idle_exit: float | None = None
    """With ``claim``: end once nothing has run for this many seconds."""

    @classmethod
    def from_args(
        cls,
        args: argparse.Namespace,
        env: dict[str, str],
        prefix: str = _ENV,
        descriptor: Path | None = None,
    ) -> Config:
        """Reads flags, then ``<prefix>*`` variables (``YGG_PROCESSOR_`` for processors,
        ``YGG_EXPORT_WORKER_`` for the export worker); ``descriptor`` is the default
        descriptor file."""

        def setting(name: str, variable: str | None = None) -> str | None:
            value = getattr(args, name, None)
            if value is not None:
                return str(value)
            return env.get(prefix + (variable or name.upper()))

        url = setting("url")
        if not url:
            raise ConfigError(f"the API URL is missing (--url or {prefix}URL)")
        claim = bool(getattr(args, "claim", False)) or env.get(prefix + "CLAIM", "") in (
            "1",
            "true",
        )
        idle = setting("idle_exit")
        idle_exit = _seconds(idle, "--idle-exit") if idle else None
        if idle_exit is not None and not claim:
            raise ConfigError("--idle-exit ends a process that claims its registrations: --claim")
        processor_id, token, root, tofu = (
            _claimed(setting, env, prefix) if claim else _configured(args, setting, env, prefix)
        )
        keys = Path(setting("keys") or "processor-keys.json")
        state = setting("state")
        work_dir = setting("work_dir")
        wait = int(setting("wait") or 30)
        if not 0 <= wait <= 60:
            raise ConfigError("--wait is 0 to 60 seconds")
        jobs = _count(setting("jobs"), 1, MAX_JOBS, "--jobs")
        transfers = _count(setting("transfers"), 4, MAX_TRANSFERS, "--transfers")
        return cls(
            url=url.rstrip("/"),
            processor_id=processor_id,
            token=token,
            keys=keys,
            descriptor=Path(setting("descriptor") or descriptor or "descriptor.json"),
            state=Path(state) if state else keys.with_name(keys.stem + ".trust.json"),
            work_dir=Path(work_dir) if work_dir else None,
            wait=wait,
            root=root,
            tofu=tofu,
            jobs=jobs,
            transfers=transfers,
            claim=claim,
            idle_exit=idle_exit,
        )


_Setting = Callable[..., "str | None"]


def _claimed(setting: _Setting, env: dict[str, str], prefix: str) -> tuple[str, str, None, bool]:
    """``--claim``: the registrations come from claims, so none is configured."""
    if setting("processor", "ID") or setting("token_file") or env.get(prefix + "TOKEN"):
        raise ConfigError("--claim collects its registrations: give no registration ID or token")
    if setting("root"):
        raise ConfigError("--claim trusts each project's log on first use: give no root")
    return "", "", None, True


def _configured(
    args: argparse.Namespace, setting: _Setting, env: dict[str, str], prefix: str
) -> tuple[str, str, bytes | None, bool]:
    """One registration: its ID, its token and the trust anchor (a root, or ``--tofu``)."""
    processor_id = setting("processor", "ID")
    if not processor_id:
        what = "processor" if prefix == _ENV else "registration"
        raise ConfigError(f"the {what} ID is missing (--processor or {prefix}ID)")
    token_file = setting("token_file")
    if token_file:
        try:
            token = Path(token_file).read_text(encoding="utf-8").strip()
        except OSError as error:
            raise ConfigError(f"cannot read {token_file}: {error.strerror}") from None
    else:
        token = env.get(prefix + "TOKEN", "").strip()
    if not token:
        raise ConfigError(f"the token is missing ({prefix}TOKEN or --token-file)")
    root_text = setting("root")
    tofu = bool(getattr(args, "tofu", False)) or env.get(prefix + "TOFU", "") in ("1", "true")
    root = None
    if root_text:
        try:
            root = parse_root(root_text)
        except ValueError as error:
            raise ConfigError(str(error)) from None
    if root is not None and tofu:
        raise ConfigError("give the project's root (--root) or --tofu, not both")
    if root is None and not tofu:
        raise ConfigError(
            f"the project's root is missing (--root or {prefix}ROOT, shown in the "
            "registration dialog); --tofu trusts the log on first use instead"
        )
    return processor_id, token, root, tofu


def _seconds(value: str, flag: str) -> float:
    try:
        seconds = float(value)
    except ValueError:
        seconds = 0.0
    if not 0 < seconds < float("inf"):
        raise ConfigError(f"{flag} is a number of seconds above 0, not {value!r}")
    return seconds


def _count(value: str | None, default: int, maximum: int, flag: str) -> int:
    if value is None or value == "":
        return default
    try:
        count = int(value)
    except ValueError:
        count = 0
    if not 1 <= count <= maximum:
        raise ConfigError(f"{flag} is 1 to {maximum}")
    return count


def load_function(spec: str) -> ProcessorFunction:
    """``module:function``, imported from the current directory or the Python path."""
    module_name, _, name = spec.partition(":")
    if not module_name or not name:
        raise ConfigError("the function is given as module:function")
    if "" not in sys.path:
        sys.path.insert(0, "")
    try:
        module = importlib.import_module(module_name)
    except ImportError as error:
        raise ConfigError(f"cannot import {module_name}: {error}") from None
    function: Any = getattr(module, name, None)
    if not callable(function):
        raise ConfigError(f"{module_name} has no function {name}")
    result: ProcessorFunction = function
    return result


def _load(config: Config) -> tuple[ProcessorKeys, bytes]:
    try:
        keys = ProcessorKeys.load(config.keys)
        descriptor = config.descriptor.read_bytes()
    except OSError as error:
        raise ConfigError(f"cannot read {config.descriptor}: {error.strerror}") from None
    try:
        json.loads(descriptor)
    except ValueError:
        raise ConfigError(f"{config.descriptor} is not JSON") from None
    return keys, descriptor


def _runner(
    config: Config,
    function: ProcessorFunction | None,
    http: httpx2.AsyncClient,
    handler: SessionHandler | None = None,
    *,
    registration: Registration | None = None,
    state: Path | None = None,
) -> Runner:
    """The runner of the configured registration, or of a claimed one (``registration``, its
    pinned log in ``state``)."""
    keys, descriptor = _load(config)
    return Runner(
        function,
        processor_id=registration.processor if registration else config.processor_id,
        token=registration.token if registration else config.token,
        keys=keys,
        descriptor=descriptor,
        state_path=state or config.state,
        api=http,
        root=config.root,
        tofu=config.tofu,
        work_dir=config.work_dir,
        wait=config.wait,
        jobs=config.jobs,
        transfers=config.transfers,
        session_handler=handler,
    )


def _claimer(
    config: Config,
    http: httpx2.AsyncClient,
    function: ProcessorFunction | None,
    handler: SessionHandler | None = None,
) -> Claimer:
    keys, _ = _load(config)
    return Claimer(
        api=http,
        url=config.url,
        keys=keys,
        state=config.state.parent,
        make_runner=lambda registration, state: _runner(
            config, function, http, handler, registration=registration, state=state
        ),
        idle_exit=config.idle_exit,
    )


def _client(config: Config) -> httpx2.AsyncClient:
    agent = f"yggdrasil-processor/{__version__}"
    return httpx2.AsyncClient(
        base_url=config.url, timeout=httpx2.Timeout(60.0), headers={"User-Agent": agent}
    )


async def _check_claims(config: Config) -> int:
    """Claims once and verifies every registration held, as ``check`` verifies one."""
    found = []
    async with _client(config) as http:
        claimer = _claimer(config, http, _never)
        claimer.check_state()
        for registration in (await claimer.collect()).values():
            runner = claimer.make_runner(
                registration, claimer.state / f"{registration.processor}.trust.json"
            )
            verified = (await runner.refresh()).verified
            found.append(
                {
                    "processor": registration.processor,
                    "project": verified.project,
                    "entry": verified.registration.entry_id,
                    "access": verified.registration.access,
                    "epoch": verified.epoch,
                }
            )
    print(json.dumps(found, indent=2))
    return 0


async def _check(config: Config) -> int:
    if config.claim:
        return await _check_claims(config)
    async with _client(config) as http:
        runner = _runner(config, _never, http)
        context = await runner.refresh()
    verified = context.verified
    print(
        json.dumps(
            {
                "processor": config.processor_id,
                "project": verified.project,
                "entry": verified.registration.entry_id,
                "access": verified.registration.access,
                "epoch": verified.epoch,
                "manifestVersion": context.manifest_version,
                "descriptor": context.raw["processor"].get("descriptor"),
            },
            indent=2,
        )
    )
    return 0


def _never(job: Any) -> None:
    raise RuntimeError("check does not run jobs")


async def _run(
    config: Config, function: ProcessorFunction, once: bool, *, serve: bool = False
) -> int:
    loop = asyncio.get_running_loop()
    async with _client(config) as http:
        handler = cast("SessionHandler", function) if serve else None
        runner: Runner | Claimer
        if config.claim:
            if once:
                raise ConfigError("--once runs one registration's job: not with --claim")
            runner = _claimer(config, http, None if serve else function, handler)
            task = asyncio.ensure_future(runner.run())
        else:
            runner = _runner(config, None if serve else function, http, handler)
            task = asyncio.ensure_future(runner.run(max_jobs=1 if once else None))
        signals = 0

        def interrupted() -> None:
            nonlocal signals
            signals += 1
            if signals == 1:
                log.warning("stopping after the current jobs (again to stop at once)")
                runner.stop()
            else:
                log.warning("stopping now; jobs in progress return to the queue")
                task.cancel()

        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, interrupted)
            except (NotImplementedError, RuntimeError):  # Windows
                signal.signal(sig, lambda *_: loop.call_soon_threadsafe(interrupted))
        try:
            await task
        except asyncio.CancelledError:
            return 130
    return 0


def write_token(path: Path, token: str) -> None:
    """Writes a token, readable and writable by the owner only, replacing the file."""
    partial = path.with_name(path.name + ".partial")
    fd = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, stat.S_IRUSR | stat.S_IWUSR)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        out.write(token + "\n")
    partial.replace(path)


Verify = Callable[[Config, httpx2.AsyncClient], Awaitable[None]]


def run_pairing(
    args: argparse.Namespace,
    env: dict[str, str],
    *,
    prefix: str,
    kind: str,
    program: str,
    descriptor: Path,
    verify: Verify,
    run_hint: str,
) -> int:
    """``pair``: enter the admin's code, wait for the registration, check the project's log
    against the root it hands over, keep the token and print the settings ``run`` needs."""

    def setting(name: str, variable: str | None = None) -> str | None:
        value = getattr(args, name, None)
        if value is not None:
            return str(value)
        return env.get(prefix + (variable or name.upper()))

    url = (setting("url") or "").rstrip("/")
    if not url:
        raise ConfigError(f"the API URL is missing (--url or {prefix}URL)")
    keys_path = Path(setting("keys") or "processor-keys.json")
    if keys_path.exists():
        keys = ProcessorKeys.load(keys_path)
    else:
        keys = ProcessorKeys.generate()
        keys.save(keys_path)
        print(f"Made new keys in {keys_path}; keep that file private.", file=sys.stderr)
    descriptor_path = Path(setting("descriptor") or descriptor)
    try:
        descriptor_bytes = descriptor_path.read_bytes()
    except OSError as error:
        raise ConfigError(f"cannot read {descriptor_path}: {error.strerror}") from None
    try:
        json.loads(descriptor_bytes)
    except ValueError:
        raise ConfigError(f"{descriptor_path} is not JSON") from None
    root = None
    if root_text := setting("root"):
        try:
            root = parse_root(root_text)
        except ValueError as error:
            raise ConfigError(str(error)) from None
    token_path = Path(setting("token_file") or keys_path.with_name(keys_path.stem + ".token"))
    state = setting("state")

    def redeemed(pairing: Pairing) -> None:
        try:
            until = datetime.fromisoformat(pairing.expires_at.replace("Z", "+00:00"))
            when = f" (until {until.astimezone():%H:%M})"
        except ValueError:
            when = ""
        print(f"Code accepted. Waiting for the project admin to confirm{when}…", file=sys.stderr)

    agent = f"{program}/{__version__}"

    async def paired_and_checked() -> Paired | None:
        async with httpx2.AsyncClient(
            base_url=url, timeout=httpx2.Timeout(60.0), headers={"User-Agent": agent}
        ) as http:
            try:
                paired = await pair(
                    http,
                    url,
                    args.code,
                    kind,
                    keys,
                    descriptor_bytes,
                    root=root,
                    on_redeemed=redeemed,
                )
            except ApiError as error:
                hint = problem_hint(error)
                if hint is None:
                    raise
                print(f"{program}: {hint}", file=sys.stderr)
                return None
            config = Config(
                url=url,
                processor_id=paired.processor,
                token=paired.token,
                keys=keys_path,
                descriptor=descriptor_path,
                state=Path(state) if state else keys_path.with_name(keys_path.stem + ".trust.json"),
                work_dir=None,
                wait=0,
                root=paired.root,
            )
            # The registration must be in the project's log under that root, naming these keys and
            # this descriptor, before the token is kept.
            await verify(config, http)
        return paired

    paired = asyncio.run(paired_and_checked())
    if paired is None:
        return 4
    write_token(token_path, paired.token)
    print(f"Paired with project {paired.project}. The token is in {token_path}.", file=sys.stderr)
    print(
        f"{run_hint} --url {url} --processor {paired.processor} --root {paired.root.hex()} "
        f"--keys {keys_path} --descriptor {descriptor_path} --token-file {token_path}"
    )
    return 0


async def _verify_processor(config: Config, http: httpx2.AsyncClient) -> None:
    await _runner(config, _never, http).refresh()


def add_pairing_arguments(parser: argparse.ArgumentParser, env: str, descriptor: str) -> None:
    parser.add_argument("code", help="the code the project admin gives you (ABCD-2345)")
    parser.add_argument("--url", help=f"API base URL ({env}URL)")
    parser.add_argument(
        "--keys", help=f"keys file, made if missing ({env}KEYS; processor-keys.json)"
    )
    parser.add_argument(
        "--descriptor", help=f"the descriptor to register ({env}DESCRIPTOR; {descriptor})"
    )
    parser.add_argument(
        "--root",
        help=f"the project's root, if the admin gave it to you ({env}ROOT): another is refused",
    )
    parser.add_argument("--token-file", help="where to keep the token (<keys>.token)")
    parser.add_argument("--state", help=f"trust state file ({env}STATE; <keys>.trust.json)")


def _keygen(args: argparse.Namespace) -> int:
    path = Path(args.keys)
    keys = ProcessorKeys.generate()
    keys.save(path, overwrite=args.force)
    print(json.dumps(keys.public_keys(), indent=2))
    print(
        f"Keys written to {path}; give the public keys above to a project admin.", file=sys.stderr
    )
    return 0


def _public_keys(args: argparse.Namespace) -> int:
    print(json.dumps(ProcessorKeys.load(Path(args.keys)).public_keys(), indent=2))
    return 0


def _connection(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--url", help="API base URL (YGG_PROCESSOR_URL)")
    parser.add_argument("--processor", help="registration ID (YGG_PROCESSOR_ID)")
    parser.add_argument("--token-file", help="file holding the token (else YGG_PROCESSOR_TOKEN)")
    parser.add_argument("--keys", help="keys file (YGG_PROCESSOR_KEYS; processor-keys.json)")
    parser.add_argument(
        "--descriptor", help="the registered descriptor (YGG_PROCESSOR_DESCRIPTOR; descriptor.json)"
    )
    parser.add_argument(
        "--state", help="trust state file (YGG_PROCESSOR_STATE; <keys>.trust.json beside the keys)"
    )
    parser.add_argument(
        "--root",
        help="the project's root, the trust anchor the registration dialog shows "
        "(YGG_PROCESSOR_ROOT; required unless --tofu)",
    )
    parser.add_argument(
        "--tofu",
        action="store_true",
        default=None,
        help="trust the project's log on first use, without a root (YGG_PROCESSOR_TOFU=1): a "
        "server could show a forged log at first contact",
    )
    parser.add_argument(
        "--claim",
        action="store_true",
        default=None,
        help="collect every registration of these keys with signed claims (YGG_PROCESSOR_CLAIM=1), "
        "for a processor the installation offers in its catalog: no ID, token or root; tokens "
        "and pinned logs are kept in the state file's directory",
    )


def _idle_exit(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--idle-exit",
        type=float,
        metavar="SECONDS",
        help="with --claim: end, with status 0, once no registration has had a job or session for "
        "this long (YGG_PROCESSOR_IDLE_EXIT; default: never)",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="ygg-processor", description=__doc__.split("\n\n")[0])
    parser.add_argument("--version", action="version", version=__version__)
    parser.add_argument("-v", "--verbose", action="store_true", help="debug logging")
    commands = parser.add_subparsers(dest="command", required=True)

    paired = commands.add_parser(
        "pair", help="register with the code a project admin gives you, then print the settings"
    )
    add_pairing_arguments(paired, _ENV, "descriptor.json")

    keygen = commands.add_parser("keygen", help="generate the processor's keys")
    keygen.add_argument("--keys", default="processor-keys.json", help="where to write them")
    keygen.add_argument("--force", action="store_true", help="overwrite an existing file")

    public = commands.add_parser("public-keys", help="print the public keys of a keys file")
    public.add_argument("--keys", default="processor-keys.json")

    check = commands.add_parser("check", help="verify the registration and the project's log")
    _connection(check)

    run = commands.add_parser("run", help="claim and run jobs with module:function")
    run.add_argument(
        "function",
        nargs="?",
        help="the processor function, module:function (YGG_PROCESSOR_FUNCTION)",
    )
    _connection(run)
    run.add_argument("--work-dir", help="where jobs decrypt their inputs (YGG_PROCESSOR_WORK_DIR)")
    run.add_argument("--wait", type=int, help="seconds a claim waits for a job (0-60; 30)")
    run.add_argument(
        "--jobs",
        type=int,
        help=f"jobs run at once in this process, each under its own lease (YGG_PROCESSOR_JOBS; "
        f"1-{MAX_JOBS}, 1)",
    )
    run.add_argument(
        "--transfers",
        type=int,
        help=f"downloads or uploads at once within a job (YGG_PROCESSOR_TRANSFERS; "
        f"1-{MAX_TRANSFERS}, 4)",
    )
    _idle_exit(run)
    run.add_argument("--once", action="store_true", help="exit after one job")

    serve = commands.add_parser("serve", help="answer interactive sessions with module:handler")
    serve.add_argument(
        "function",
        nargs="?",
        help="the session handler, module:function (YGG_PROCESSOR_FUNCTION)",
    )
    _connection(serve)
    serve.add_argument(
        "--work-dir", help="where sessions decrypt their inputs (YGG_PROCESSOR_WORK_DIR)"
    )
    serve.add_argument("--wait", type=int, help="seconds a claim waits for a session (0-60; 30)")
    serve.add_argument(
        "--jobs",
        type=int,
        help=f"sessions served at once in this process (YGG_PROCESSOR_JOBS; 1-{MAX_JOBS}, 1)",
    )
    serve.add_argument(
        "--transfers",
        type=int,
        help=f"input downloads at once within a session (YGG_PROCESSOR_TRANSFERS; "
        f"1-{MAX_TRANSFERS}, 4)",
    )
    _idle_exit(serve)
    serve.add_argument("--once", action="store_true", help="exit after one session")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )
    logging.getLogger("httpx2").setLevel(logging.WARNING)
    try:
        if args.command == "keygen":
            return _keygen(args)
        if args.command == "public-keys":
            return _public_keys(args)
        if args.command == "pair":
            return run_pairing(
                args,
                dict(os.environ),
                prefix=_ENV,
                kind="processor",
                program="ygg-processor",
                descriptor=Path("descriptor.json"),
                verify=_verify_processor,
                run_hint="ygg-processor run <module:function>",
            )
        config = Config.from_args(args, dict(os.environ))
        if args.command == "check":
            return asyncio.run(_check(config))
        spec = args.function or os.environ.get(_ENV + "FUNCTION")
        if not spec:
            raise ConfigError("the function is missing (module:function or YGG_PROCESSOR_FUNCTION)")
        return asyncio.run(
            _run(config, load_function(spec), args.once, serve=args.command == "serve")
        )
    except (ConfigError, KeyFileError) as error:
        print(f"ygg-processor: {error}", file=sys.stderr)
        return 2
    except TrustError as error:
        print(f"ygg-processor: refusing to process: {error}", file=sys.stderr)
        return 3
    except ApiError as error:
        print(f"ygg-processor: {error}", file=sys.stderr)
        return 4
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
