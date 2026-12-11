"""Conector ISBN da BrasilAPI para CBL e Mercado Editorial."""

from __future__ import annotations

import asyncio
from itertools import islice

import httpx

from app.marc.isbn import normalize_isbn

from .base import (
    BookData,
    cover_url,
    isbn_values,
    json_object,
    matches_isbn,
    page_count,
    publication_date,
    text,
    text_list,
    to_candidate,
)
from .openlibrary import OpenLibrarySource
from .protocol import BookMetadataQuery, SourceCandidate, SourceProtocol

_ISBN_URL = "https://brasilapi.com.br/api/isbn/v1"
_BRAZILIAN_GROUPS = ("97865", "97885")


class CBLSource:
    source_id = "cbl"
    display_name = "CBL / BrasilAPI"
    authority_rank = 65
    protocol: SourceProtocol = "rest"

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client
        self._discovery = OpenLibrarySource(client, edition_language="por")

    async def search_by_isbn(
        self, isbn13: str, isbn10: str | None
    ) -> list[SourceCandidate]:
        if not isbn13.startswith(_BRAZILIAN_GROUPS):
            return []
        for isbn in (isbn13, isbn10):
            if not isbn:
                continue
            response = await self._client.get(
                f"{_ISBN_URL}/{isbn}", params={"providers": "cbl,mercado-editorial"}
            )
            if response.status_code == 404:
                continue
            book = json_object(response)
            identifier = text(book.get("isbn")) or isbn
            title = text(book.get("title"))
            if not title or not matches_isbn([identifier], isbn13):
                continue
            return [
                to_candidate(
                    self.source_id,
                    BookData(
                        title=title,
                        subtitle=text(book.get("subtitle")),
                        authors=text_list(book.get("authors")),
                        isbns=[identifier],
                        publisher=text(book.get("publisher")),
                        place=text(book.get("location")),
                        published=publication_date(book.get("year")),
                        edition=text(book.get("edition")),
                        pages=page_count(book.get("page_count")),
                        language=text(book.get("language")),
                        subjects=text_list(book.get("subjects")),
                        summary=text(book.get("synopsis")),
                        dewey=text(book.get("dewey_decimal_classification")),
                        cover_url=cover_url(book.get("cover_url")),
                    ),
                )
            ]
        return []

    async def search_by_metadata(
        self, query: BookMetadataQuery
    ) -> list[SourceCandidate]:
        """Descobre ISBNs por título e autor para confirmá-los na BrasilAPI."""
        discovered = await self._discovery.search_by_metadata(query)
        identifiers = isbn_values(
            value
            for candidate in discovered
            for field in candidate.record.get_fields("020")
            for value in field.get_subfields("a")
        )
        normalized = dict.fromkeys(
            pair
            for value in identifiers
            if (pair := normalize_isbn(value))[0].startswith(_BRAZILIAN_GROUPS)
        )
        results = await asyncio.gather(
            *(
                self.search_by_isbn(isbn13, isbn10)
                for isbn13, isbn10 in islice(normalized, 3)
            ),
            return_exceptions=True,
        )
        candidates = [
            candidate
            for result in results
            if isinstance(result, list)
            for candidate in result
        ]
        if not candidates:
            for result in results:
                if isinstance(result, BaseException):
                    raise result
        return candidates
