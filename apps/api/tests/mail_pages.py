"""Emails as a mail program shows them."""

from email.message import EmailMessage
from html.parser import HTMLParser


def parts(msg: EmailMessage) -> tuple[str, str]:
    """An email's text and its page."""
    text, page = msg.get_body(("plain",)), msg.get_body(("html",))
    assert text is not None and page is not None
    return text.get_content(), page.get_content()


class _Reader(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.seen: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.skip += tag in ("style", "title")
        if tag in ("p", "td", "h1", "li", "br"):
            self.seen.append("\n")

    def handle_endtag(self, tag: str) -> None:
        self.skip -= tag in ("style", "title")

    def handle_data(self, data: str) -> None:
        if not self.skip:
            self.seen.append(data)


def shown(page: str) -> str:
    """The words of a page as a mail program shows and copies them, a line per block."""
    reader = _Reader()
    reader.feed(page)
    return "\n".join(line for line in "".join(reader.seen).split("\n") if line.strip())
