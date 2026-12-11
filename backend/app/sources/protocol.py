"""Contrato e execução concorrente das fontes de catálogo."""

from __future__ import annotations

import asyncio
import logging
from abc import abstractmethod
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from time import monotonic
from typing import Literal, Protocol

from pymarc import Record  # type: ignore[import-untyped]

logger = logging.getLogger(__name__)
SourceProtocol = Literal["z3950", "sru", "rest"]


@dataclass(frozen=True)
class BookMetadataQuery:
    title: str
    author: str | None = None


@dataclass(frozen=True)
class SourceCandidate:
    source_id: str
    record: Record
    cover_url: str | None = None


class CatalogSource(Protocol):
    source_id: str
    display_name: str
    authority_rank: int
    protocol: SourceProtocol

    @abstractmethod
    async def search_by_isbn(
        self, isbn13: str, isbn10: str | None
    ) -> list[SourceCandidate]:
        raise TypeError("A fonte deve implementar consulta por ISBN.")

    @abstractmethod
    async def search_by_metadata(
        self, query: BookMetadataQuery
    ) -> list[SourceCandidate]:
        raise TypeError("A fonte deve implementar consulta por metadados.")


@dataclass
class _Circuit:
    failures: int = 0
    opened_at: float | None = None
    probing: bool = False
    generation: int = 0


class CatalogSources:
    """Executa consultas independentes e isola indisponibilidade por fonte."""

    def __init__(
        self,
        sources: Iterable[CatalogSource],
        *,
        failure_threshold: int = 3,
        cooldown: float = 60.0,
        rest_timeout: float = 5.0,
        z3950_timeout: float = 8.0,
    ) -> None:
        if (
            failure_threshold < 1
            or cooldown < 0
            or min(rest_timeout, z3950_timeout) <= 0
        ):
            raise ValueError("Parâmetros inválidos para a execução das fontes.")
        self.sources = {source.source_id: source for source in sources}
        self._circuits = {source_id: _Circuit() for source_id in self.sources}
        self._failure_threshold = failure_threshold
        self._cooldown = cooldown
        self._rest_timeout = rest_timeout
        self._z3950_timeout = z3950_timeout

    async def search_by_isbn(
        self,
        isbn13: str,
        isbn10: str | None,
        *,
        source_ids: Iterable[str] | None = None,
    ) -> list[SourceCandidate]:
        return await self._search(
            lambda source: source.search_by_isbn(isbn13, isbn10), source_ids
        )

    async def search_by_metadata(
        self, query: BookMetadataQuery, *, source_ids: Iterable[str] | None = None
    ) -> list[SourceCandidate]:
        return await self._search(
            lambda source: source.search_by_metadata(query), source_ids
        )

    async def _search(
        self,
        lookup: Callable[[CatalogSource], Awaitable[list[SourceCandidate]]],
        source_ids: Iterable[str] | None,
    ) -> list[SourceCandidate]:
        selected = self.sources.keys() if source_ids is None else set(source_ids)
        results = await asyncio.gather(
            *(
                self._run(source, lookup)
                for source_id, source in self.sources.items()
                if source_id in selected
            )
        )
        return [candidate for records in results for candidate in records]

    async def _run(
        self,
        source: CatalogSource,
        lookup: Callable[[CatalogSource], Awaitable[list[SourceCandidate]]],
    ) -> list[SourceCandidate]:
        circuit = self._circuits[source.source_id]
        opened_at = circuit.opened_at
        if opened_at is not None:
            if circuit.probing or monotonic() - opened_at < self._cooldown:
                return []
            circuit.probing = True

        generation = circuit.generation
        timeout = (
            self._z3950_timeout if source.protocol == "z3950" else self._rest_timeout
        )
        try:
            async with asyncio.timeout(timeout):
                result = await lookup(source)
        # Isola falhas da fonte e evita registrar URLs que podem conter credenciais.
        except Exception as error:  # noqa: BLE001
            if generation == circuit.generation:
                circuit.failures += 1
                if opened_at is not None or circuit.failures >= self._failure_threshold:
                    circuit.opened_at = monotonic()
                    circuit.generation += 1
            logger.warning(
                "Falha na consulta à fonte %s (%s).",
                source.source_id,
                type(error).__name__,
            )
            return []
        else:
            if generation == circuit.generation:
                circuit.failures = 0
                circuit.opened_at = None
            return result
        finally:
            if opened_at is not None:
                circuit.probing = False
