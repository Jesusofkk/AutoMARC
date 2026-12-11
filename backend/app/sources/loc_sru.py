"""Recuperação de registros MARCXML no catálogo da Library of Congress."""

from __future__ import annotations

import re
from io import BytesIO
from xml.etree import ElementTree as ET

import httpx
from pymarc import Leader, Record  # type: ignore[import-untyped]
from pymarc.marcxml import parse_xml_to_array  # type: ignore[import-untyped]

from .base import matches_isbn
from .protocol import BookMetadataQuery, SourceCandidate, SourceProtocol

_URL = "https://lx2.loc.gov/sru/lcdb"
_SRU = "{http://www.loc.gov/zing/srw/}"
_MARC = "{http://www.loc.gov/MARC21/slim}"


class _CatalogXML(ET.TreeBuilder):
    def doctype(self, name: str, pubid: str | None, system: str | None) -> None:
        raise ValueError("A resposta SRU contém uma declaração XML inesperada.")


def _parse_xml(body: str | bytes) -> ET.Element:
    return ET.fromstring(body, parser=ET.XMLParser(target=_CatalogXML()))


def _term(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _record_matches(record: Record, isbn13: str) -> bool:
    values = (
        match[1]
        for field in record.get_fields("020")
        for value in field.get_subfields("a")
        if (match := re.match(r"\s*([0-9Xx][0-9Xx -]*)", value))
    )
    return matches_isbn(values, isbn13)


class LibraryOfCongressSource:
    source_id = "loc_sru"
    display_name = "Library of Congress"
    authority_rank = 90
    protocol: SourceProtocol = "sru"

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client

    async def search_by_isbn(
        self, isbn13: str, isbn10: str | None
    ) -> list[SourceCandidate]:
        query = " or ".join(
            f"bath.isbn = {_term(isbn)}" for isbn in (isbn13, isbn10) if isbn
        )
        candidates = await self._search(query)
        return [
            candidate
            for candidate in candidates
            if _record_matches(candidate.record, isbn13)
        ]

    async def search_by_metadata(
        self, query: BookMetadataQuery
    ) -> list[SourceCandidate]:
        terms = f"dc.title = {_term(query.title)}"
        if query.author:
            terms += f" and dc.author = {_term(query.author)}"
        return await self._search(terms)

    async def _search(self, query: str) -> list[SourceCandidate]:
        response = await self._client.get(
            _URL,
            params={
                "version": "1.1",
                "operation": "searchRetrieve",
                "recordSchema": "marcxml",
                "recordPacking": "xml",
                "maximumRecords": "10",
                "query": query,
            },
        )
        response.raise_for_status()
        envelope = _parse_xml(response.content)
        if envelope.tag != f"{_SRU}searchRetrieveResponse":
            raise ValueError(
                "A Library of Congress retornou uma resposta SRU inválida."
            )

        collection = ET.Element(f"{_MARC}collection")
        for data in envelope.findall(f"./{_SRU}records/{_SRU}record/{_SRU}recordData"):
            if len(data) == 0 and data.text and data.text.strip():
                data.append(_parse_xml(data.text.strip()))
            collection.extend(data.iterfind(f".//{_MARC}record"))
        if len(collection) == 0 and (
            envelope.find(f"{_SRU}diagnostics") is not None
            or envelope.findtext(f"{_SRU}numberOfRecords") != "0"
        ):
            raise ValueError(
                "A Library of Congress não retornou os registros MARCXML solicitados."
            )

        candidates = []
        for record in parse_xml_to_array(
            BytesIO(ET.tostring(collection, encoding="utf-8")),
            strict=True,
            normalize_form="NFC",
        ):
            leader = str(record.leader)
            if (
                len(leader) != 24
                or leader[9] not in {" ", "a"}
                or not record.get_fields("245")
            ):
                continue
            # O parser XML já decodificou os caracteres. O Leader precisa refletir a saída UTF-8.
            record.leader = Leader(leader[:9] + "a" + leader[10:])
            candidates.append(SourceCandidate(self.source_id, record))
        return candidates
