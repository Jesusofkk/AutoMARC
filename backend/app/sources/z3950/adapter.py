"""Adapta consultas bibliográficas e registros ISO 2709 ao CatalogSource."""

from __future__ import annotations

import os

from app.marc.encoding import decode_record
from app.sources.base import isbn_values, text
from app.sources.protocol import BookMetadataQuery, SourceCandidate, SourceProtocol

from .yaz_subprocess import YazSubprocess, Z3950Target


class Z3950Source:
    """Fonte de catálogo executada pelo circuito de falhas de CatalogSources."""

    protocol: SourceProtocol = "z3950"

    def __init__(
        self,
        source_id: str,
        display_name: str,
        authority_rank: int,
        target: Z3950Target,
        transport: YazSubprocess | None = None,
        *,
        max_records: int = 10,
    ) -> None:
        if not 1 <= max_records <= 100:
            raise ValueError("O limite da consulta Z39.50 deve estar entre 1 e 100.")
        self.source_id = source_id
        self.display_name = display_name
        self.authority_rank = authority_rank
        self.target = target
        self.transport = transport if transport is not None else YazSubprocess()
        self.max_records = max_records

    async def search_by_isbn(
        self, isbn13: str, isbn10: str | None
    ) -> list[SourceCandidate]:
        isbns = isbn_values((isbn13, isbn10 or ""))
        if not isbns:
            return []
        terms = [_term(7, isbn) for isbn in isbns]
        return await self._search(terms[0] if len(terms) == 1 else "@or " + " ".join(terms))

    async def search_by_metadata(self, query: BookMetadataQuery) -> list[SourceCandidate]:
        title = text(query.title)
        if not title:
            return []
        author = text(query.author)
        pqf = _term(4, title)
        if author:
            pqf = f"@and {pqf} {_term(1003, author)}"
        return await self._search(pqf)

    async def _search(self, pqf: str) -> list[SourceCandidate]:
        data = await self.transport.search(self.target, pqf, max_records=self.max_records)
        try:
            records = _split_records(data)
        except ValueError:
            if os.name != "nt" or b"\r\n" not in data:
                raise
            records = _split_records(data.replace(b"\r\n", b"\n"))
        return [
            SourceCandidate(
                self.source_id, decode_record(record, legacy_encoding=self.target.legacy_encoding)
            )
            for record in records[: self.max_records]
        ]


def _term(attribute: int, value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'@attr 1={attribute} "{escaped}"'


def _split_records(data: bytes) -> list[bytes]:
    records: list[bytes] = []
    start = 0
    while start < len(data):
        size = data[start : start + 5]
        if len(size) != 5 or not size.isdigit():
            raise ValueError("Comprimento inválido no registro ISO 2709 retornado.")
        end = start + int(size)
        if end - start < 26 or end > len(data) or data[end - 1] != 0x1D:
            raise ValueError("Registro ISO 2709 incompleto na resposta Z39.50.")
        records.append(data[start:end])
        start = end
    return records
