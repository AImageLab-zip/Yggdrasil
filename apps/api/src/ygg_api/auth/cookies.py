"""Session cookie names and the checks that keep them from being planted.

Both session cookies carry the ``__Host-`` prefix: browsers accept such a cookie only when it is
Secure, has ``Path=/`` and no ``Domain``, and is set by the host itself. A page on a sibling host
(the storage host, say) can therefore neither set nor shadow them (review findings H1 and L12).

As a second line, a request that carries two values for a session cookie name is refused with
401 ``duplicate-cookie``: one of them was planted, and the server cannot tell which. Starlette's
own parser silently keeps the last one, so the raw ``Cookie`` headers are read here.

The cookies' former names (``ygg_access`` on ``/v1``, ``ygg_refresh`` on ``/v1/auth``) no longer
authenticate; a response to a request that still carries them clears them.
"""

from collections import Counter
from collections.abc import Iterable

from starlette.datastructures import MutableHeaders
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from ygg_api.errors import problem_response

ACCESS_COOKIE = "__Host-ygg_access"
REFRESH_COOKIE = "__Host-ygg_refresh"
BROWSER_COOKIE = "__Host-ygg_browser"
"""A random value of a browser someone asked to be remembered on (``auth.browsers``). It opens
nothing: it only tells a browser the account knows from a new one. Signing out keeps it."""
COOKIE_PATH = "/"
"""``__Host-`` cookies must have ``Path=/``."""
SESSION_COOKIES = (ACCESS_COOKIE, REFRESH_COOKIE)
LEGACY_COOKIES = (("ygg_access", "/v1"), ("ygg_refresh", "/v1/auth"))
"""Names and paths the session cookies had before they were renamed."""


def cookie_names(headers: Iterable[tuple[bytes, bytes]]) -> Counter[str]:
    """How often each cookie name occurs in a request's ``Cookie`` headers."""
    names: Counter[str] = Counter()
    for key, value in headers:
        if key != b"cookie":
            continue
        for pair in value.decode("latin-1").split(";"):
            name = pair.partition("=")[0].strip()
            if name:
                names[name] += 1
    return names


def set_cookie(response: Response, name: str, value: str, *, max_age: int | None) -> None:
    """Set one of the ``__Host-`` cookies; without ``max_age`` it ends with the browser."""
    response.set_cookie(
        name,
        value,
        max_age=max_age,
        path=COOKIE_PATH,
        secure=True,
        httponly=True,
        samesite="strict",
    )


def clear_cookies(response: Response) -> None:
    """Expire both session cookies."""
    for name in SESSION_COOKIES:
        response.delete_cookie(
            name, path=COOKIE_PATH, secure=True, httponly=True, samesite="strict"
        )


def _clear_legacy(response: Response, names: Counter[str]) -> None:
    for name, path in LEGACY_COOKIES:
        if names[name]:
            response.delete_cookie(name, path=path, secure=True, httponly=True, samesite="strict")


class SessionCookieMiddleware:
    """Refuses duplicated session cookies and clears the legacy ones."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        names = cookie_names(scope["headers"])
        if any(names[name] > 1 for name in SESSION_COOKIES):
            response = problem_response(
                401,
                "duplicate-cookie",
                detail="The request carries a session cookie twice. Sign in again.",
            )
            clear_cookies(response)
            _clear_legacy(response, names)
            await response(scope, receive, send)
            return
        if not any(names[name] for name, _ in LEGACY_COOKIES):
            await self.app(scope, receive, send)
            return

        cleanup = Response()
        _clear_legacy(cleanup, names)
        expired = [(k, v) for k, v in cleanup.raw_headers if k == b"set-cookie"]

        async def clearing(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                for _, value in expired:
                    headers.append("set-cookie", value.decode("latin-1"))
            await send(message)

        await self.app(scope, receive, clearing)
