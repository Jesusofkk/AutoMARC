"""Consultas de edições e obras na Open Library."""

from __future__ import annotations

import httpx

from .base import (
    BookData,
    cover_url,
    json_object,
    object_list,
    page_count,
    publication_date,
    text,
    text_list,
    to_candidate,
)
from .protocol import BookMetadataQuery, SourceCandidate, SourceProtocol

_BOOKS_URL = "https://openlibrary.org/api/books"
_SEARCH_URL = "https://openlibrary.org/search.json"
_SEARCH_FIELDS = (
    "key,title,subtitle,author_name,subject,description,cover_i,first_publish_year,"
    "editions,editions.key,editions.title,editions.subtitle,editions.isbn,"
    "editions.publisher,editions.publish_year,editions.language,editions.cover_i,"
    "editions.number_of_pages_median"
)


def _names(value: object) -> list[str]:
    return [name for item in object_list(value) if (name := text(item.get("name")))]


def _summary(value: object) -> str:
    return text(value.get("value")) if isinstance(value, dict) else text(value)


class OpenLibrarySource:
    source_id = "openlibrary"
    display_name = "Open Library"
    authority_rank = 35
    protocol: SourceProtocol = "rest"

    def __init__(
        self, client: httpx.AsyncClient, *, edition_language: str | None = None
    ) -> None:
        self._client = client
        self._edition_language = edition_language

    async def search_by_isbn(
        self, isbn13: str, isbn10: str | None
    ) -> list[SourceCandidate]:
        keys = [f"ISBN:{isbn}" for isbn in (isbn13, isbn10) if isbn]
        response = await self._client.get(
            _BOOKS_URL,
            params={"bibkeys": ",".join(keys), "format": "json", "jscmd": "data"},
        )
        payload = json_object(response)
        for key in keys:
            book = payload.get(key)
            if not isinstance(book, dict) or not (title := text(book.get("title"))):
                continue
            identifiers = book.get("identifiers")
            isbns = [key.removeprefix("ISBN:")]
            if isinstance(identifiers, dict):
                isbns.extend(text_list(identifiers.get("isbn_13")))
                isbns.extend(text_list(identifiers.get("isbn_10")))
            covers = book.get("cover")
            image = None
            if isinstance(covers, dict):
                image = cover_url(covers.get("medium")) or cover_url(
                    covers.get("large")
                )
                image = image or cover_url(covers.get("small"))
            return [
                to_candidate(
                    self.source_id,
                    BookData(
                        title=title,
                        subtitle=text(book.get("subtitle")),
                        authors=_names(book.get("authors")),
                        isbns=isbns,
                        publisher=", ".join(_names(book.get("publishers"))),
                        place=", ".join(_names(book.get("publish_places"))),
                        published=publication_date(book.get("publish_date")),
                        edition=text(book.get("edition_name")),
                        pages=page_count(book.get("number_of_pages")),
                        extent=text(book.get("pagination")),
                        subjects=_names(book.get("subjects")),
                        summary=_summary(book.get("description")),
                        control_number=text(book.get("key")),
                        cover_url=image,
                    ),
                )
            ]
        return []

    async def search_by_metadata(
        self, query: BookMetadataQuery
    ) -> list[SourceCandidate]:
        params = {"title": query.title, "fields": _SEARCH_FIELDS, "limit": "10"}
        if query.author:
            params["author"] = query.author
        if self._edition_language:
            params["q"] = f"language:{self._edition_language}"
        response = await self._client.get(_SEARCH_URL, params=params)
        candidates = []
        for work in object_list(json_object(response).get("docs")):
            editions = work.get("editions")
            docs = (
                object_list(editions.get("docs")) if isinstance(editions, dict) else []
            )
            edition = docs[0] if docs else {}
            title = text(edition.get("title")) or text(work.get("title"))
            if not title:
                continue
            years = edition.get("publish_year")
            date = (
                years[0]
                if isinstance(years, list) and years
                else work.get("first_publish_year")
            )
            languages = text_list(edition.get("language"))
            cover_id = edition.get("cover_i") or work.get("cover_i")
            image = None
            if type(cover_id) is int and cover_id > 0:
                image = f"https://covers.openlibrary.org/b/id/{cover_id}-M.jpg"
            candidates.append(
                to_candidate(
                    self.source_id,
                    BookData(
                        title=title,
                        subtitle=text(edition.get("subtitle"))
                        or text(work.get("subtitle")),
                        authors=text_list(work.get("author_name")),
                        isbns=text_list(edition.get("isbn")),
                        publisher=", ".join(text_list(edition.get("publisher"))),
                        published=publication_date(date),
                        pages=page_count(edition.get("number_of_pages_median")),
                        language=languages[0] if languages else "",
                        subjects=text_list(work.get("subject")),
                        summary=_summary(work.get("description")),
                        control_number=text(edition.get("key"))
                        or text(work.get("key")),
                        cover_url=image,
                    ),
                )
            )
        return candidates
