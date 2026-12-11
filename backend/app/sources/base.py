"""Mapeamento dos metadados REST para campos bibliográficos MARC 21."""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from unicodedata import normalize
from urllib.parse import urlsplit

import httpx
from pymarc import Field, Record  # type: ignore[import-untyped]

from app.marc.isbn import normalize_isbn, validate_isbn

from .protocol import SourceCandidate

_LANGUAGES = {
    "ar": "ara",
    "de": "ger",
    "en": "eng",
    "es": "spa",
    "fr": "fre",
    "it": "ita",
    "ja": "jpn",
    "ko": "kor",
    "nl": "dut",
    "pt": "por",
    "ru": "rus",
    "zh": "chi",
    "deu": "ger",
    "fra": "fre",
    "nld": "dut",
    "zho": "chi",
    "português": "por",
}


def text(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return normalize("NFC", re.sub(r"[\x00-\x1f\x7f]+", " ", value).strip())


def object_list(value: object) -> list[dict[str, object]]:
    if isinstance(value, list):
        return [item for item in value if isinstance(item, dict)]
    return []


def text_list(value: object) -> list[str]:
    if isinstance(value, list):
        return [cleaned for item in value if (cleaned := text(item))]
    return []


def publication_date(value: object) -> str:
    return str(value) if type(value) is int and 1000 <= value < 10000 else text(value)


def page_count(value: object) -> int | None:
    return value if type(value) is int and value > 0 else None


def isbn_values(values: Iterable[str]) -> list[str]:
    compact = (re.sub(r"[\s-]", "", value).upper() for value in values)
    return list(dict.fromkeys(value for value in compact if validate_isbn(value)))


def matches_isbn(values: Iterable[str], isbn13: str) -> bool:
    return any(normalize_isbn(value)[0] == isbn13 for value in isbn_values(values))


def cover_url(value: object) -> str | None:
    url = text(value)
    try:
        parts = urlsplit(url)
        if (
            parts.scheme in {"http", "https"}
            and parts.hostname
            and parts.username is None
        ):
            return url
    except ValueError:
        return None
    return None


def json_object(response: httpx.Response) -> dict[str, object]:
    response.raise_for_status()
    payload = response.json()
    if not isinstance(payload, dict):
        raise TypeError("A fonte retornou um objeto JSON inválido.")
    return payload


@dataclass(frozen=True)
class BookData:
    title: str
    subtitle: str = ""
    authors: Sequence[str] = ()
    isbns: Sequence[str] = ()
    publisher: str = ""
    place: str = ""
    published: str = ""
    edition: str = ""
    pages: int | None = None
    extent: str = ""
    language: str = ""
    subjects: Sequence[str] = ()
    summary: str = ""
    dewey: str = ""
    control_number: str = ""
    cover_url: str | None = None


def to_candidate(source_id: str, book: BookData) -> SourceCandidate:
    record = Record(leader="00000nam a2200000 i 4500", force_utf8=True)
    year_match = re.search(r"\b[1-9][0-9]{3}\b", book.published)
    dates = f"s{year_match[0]}    " if year_match else "n        "
    language = book.language.casefold().split("-")[0]
    language = _LANGUAGES.get(language, language)
    if not re.fullmatch(r"[a-z]{3}", language):
        language = "und"
    fixed = [" "] * 40
    fixed[:6] = datetime.now(UTC).strftime("%y%m%d")
    fixed[6:15] = dates
    fixed[15:18] = "xx "
    fixed[35:38] = language
    if book.control_number:
        record.add_field(Field(tag="001", data=book.control_number))
    record.add_field(Field(tag="008", data="".join(fixed)))

    def add(tag: str, first: str = " ", second: str = " ", **subfields: str) -> None:
        values = [item for pair in subfields.items() if pair[1] for item in pair]
        if values:
            record.add_field(
                Field(tag=tag, indicators=[first, second], subfields=values)
            )

    for isbn in isbn_values(book.isbns):
        add("020", a=isbn)
    add("082", second="4", a=book.dewey)
    authors = list(dict.fromkeys(book.authors))
    if authors:
        add("100", "1" if "," in authors[0] else "0", a=authors[0])
    add("245", "1" if authors else "0", "0", a=book.title, b=book.subtitle)
    add("250", a=book.edition)
    add("264", second="1", a=book.place, b=book.publisher, c=book.published)
    add("300", a=book.extent or (f"{book.pages} p." if book.pages else ""))
    add("520", a=book.summary)
    for subject in dict.fromkeys(book.subjects):
        add("650", second="4", a=subject)
    for author in authors[1:]:
        add("700", "1" if "," in author else "0", a=author)
    return SourceCandidate(source_id, record, book.cover_url)
