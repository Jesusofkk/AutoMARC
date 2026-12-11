"""Conector bibliográfico da API Google Books."""

from __future__ import annotations

import httpx

from .base import (
    BookData,
    cover_url,
    json_object,
    matches_isbn,
    object_list,
    page_count,
    publication_date,
    text,
    text_list,
    to_candidate,
)
from .protocol import BookMetadataQuery, SourceCandidate, SourceProtocol

_VOLUMES_URL = "https://www.googleapis.com/books/v1/volumes"


def _phrase(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


class GoogleBooksSource:
    source_id = "google_books"
    display_name = "Google Books"
    authority_rank = 30
    protocol: SourceProtocol = "rest"

    def __init__(
        self, client: httpx.AsyncClient, *, api_key: str | None = None
    ) -> None:
        self._client = client
        self._api_key = api_key

    async def search_by_isbn(
        self, isbn13: str, isbn10: str | None
    ) -> list[SourceCandidate]:
        candidates = await self._search(f"isbn:{isbn13}", isbn13=isbn13)
        if not candidates and isbn10:
            return await self._search(f"isbn:{isbn10}", isbn13=isbn13)
        return candidates

    async def search_by_metadata(
        self, query: BookMetadataQuery
    ) -> list[SourceCandidate]:
        terms = f"intitle:{_phrase(query.title)}"
        if query.author:
            terms += f" inauthor:{_phrase(query.author)}"
        return await self._search(terms)

    async def _search(
        self, query: str, *, isbn13: str | None = None
    ) -> list[SourceCandidate]:
        params = {"q": query, "maxResults": "10", "printType": "books"}
        if self._api_key:
            params["key"] = self._api_key
        response = await self._client.get(_VOLUMES_URL, params=params)
        candidates = []
        for volume in object_list(json_object(response).get("items")):
            info = volume.get("volumeInfo")
            if not isinstance(info, dict) or not (title := text(info.get("title"))):
                continue
            isbns = [
                text(item.get("identifier"))
                for item in object_list(info.get("industryIdentifiers"))
                if item.get("type") in ("ISBN_10", "ISBN_13")
            ]
            if isbn13 and not matches_isbn(isbns, isbn13):
                continue
            images = info.get("imageLinks")
            image = None
            if isinstance(images, dict):
                image = cover_url(images.get("thumbnail")) or cover_url(
                    images.get("smallThumbnail")
                )
            candidates.append(
                to_candidate(
                    self.source_id,
                    BookData(
                        title=title,
                        subtitle=text(info.get("subtitle")),
                        authors=text_list(info.get("authors")),
                        isbns=isbns,
                        publisher=text(info.get("publisher")),
                        published=publication_date(info.get("publishedDate")),
                        pages=page_count(info.get("pageCount")),
                        language=text(info.get("language")),
                        subjects=text_list(info.get("categories")),
                        summary=text(info.get("description")),
                        control_number=text(volume.get("id")),
                        cover_url=image,
                    ),
                )
            )
        return candidates
