"""Concorrência, limites de tempo e recuperação das consultas de catálogo."""

import asyncio
from collections.abc import Awaitable, Callable

import pytest
from pymarc import Record

from app.sources import BookMetadataQuery, CatalogSources, SourceCandidate
from app.sources.protocol import SourceProtocol

ISBN13 = "9780385504201"
ISBN10 = "0385504209"


class FonteDeTeste:
    display_name = "Fonte de teste"
    authority_rank = 10

    def __init__(
        self,
        source_id: str,
        action: Callable[[], Awaitable[None]],
        protocol: SourceProtocol = "rest",
    ) -> None:
        self.source_id = source_id
        self.protocol = protocol
        self.action = action
        self.isbn_queries: list[tuple[str, str | None]] = []
        self.metadata_queries: list[BookMetadataQuery] = []

    async def search_by_isbn(
        self, isbn13: str, isbn10: str | None
    ) -> list[SourceCandidate]:
        self.isbn_queries.append((isbn13, isbn10))
        await self.action()
        return [SourceCandidate(self.source_id, Record())]

    async def search_by_metadata(
        self, query: BookMetadataQuery
    ) -> list[SourceCandidate]:
        self.metadata_queries.append(query)
        await self.action()
        return [SourceCandidate(self.source_id, Record())]


async def test_executa_em_paralelo_e_filtra_fontes() -> None:
    ambas_iniciadas = asyncio.Event()
    iniciadas = 0

    async def aguardar_outra() -> None:
        nonlocal iniciadas
        iniciadas += 1
        if iniciadas == 2:
            ambas_iniciadas.set()
        await ambas_iniciadas.wait()

    primeira = FonteDeTeste("primeira", aguardar_outra)
    segunda = FonteDeTeste("segunda", aguardar_outra)
    fontes = CatalogSources([primeira, segunda], rest_timeout=1)

    candidatos = await fontes.search_by_isbn(ISBN13, ISBN10)
    assert [item.source_id for item in candidatos] == ["primeira", "segunda"]
    assert primeira.isbn_queries == segunda.isbn_queries == [(ISBN13, ISBN10)]

    consulta = BookMetadataQuery("Um título", "Uma autora")
    candidatos = await fontes.search_by_metadata(
        consulta, source_ids=["segunda", "segunda"]
    )
    assert [item.source_id for item in candidatos] == ["segunda"]
    assert segunda.metadata_queries == [consulta]
    assert primeira.metadata_queries == []


async def test_preserva_resultados_e_aplica_timeout_por_protocolo() -> None:
    houve_cancelamento = asyncio.Event()

    async def aguardar_limite() -> None:
        try:
            await asyncio.Event().wait()
        finally:
            houve_cancelamento.set()

    async def aguardar_cancelamento_rest() -> None:
        await houve_cancelamento.wait()

    async def falhar() -> None:
        raise RuntimeError("Catálogo indisponível.")

    fontes = CatalogSources(
        [
            FonteDeTeste("sru", aguardar_limite, "sru"),
            FonteDeTeste("z3950", aguardar_cancelamento_rest, "z3950"),
            FonteDeTeste("rest", falhar),
        ],
        rest_timeout=0.02,
        z3950_timeout=1,
    )

    candidatos = await fontes.search_by_isbn(ISBN13, ISBN10)
    assert [item.source_id for item in candidatos] == ["z3950"]
    assert houve_cancelamento.is_set()


async def test_circuit_breaker_abre_e_testa_recuperacao(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    agora = 0.0
    chamadas = 0
    teste_iniciado = asyncio.Event()
    teste_liberado = asyncio.Event()

    async def consultar() -> None:
        nonlocal chamadas
        chamadas += 1
        if chamadas <= 2:
            raise RuntimeError("Catálogo indisponível.")
        if chamadas == 3:
            teste_iniciado.set()
            await teste_liberado.wait()

    monkeypatch.setattr("app.sources.protocol.monotonic", lambda: agora)
    fonte = FonteDeTeste("rest", consultar)
    fontes = CatalogSources([fonte], failure_threshold=2, cooldown=60)

    for _ in range(3):
        assert await fontes.search_by_isbn(ISBN13, ISBN10) == []
    assert chamadas == 2

    agora = 60
    tentativa = asyncio.create_task(fontes.search_by_isbn(ISBN13, ISBN10))
    try:
        await asyncio.wait_for(teste_iniciado.wait(), timeout=1)
        assert await fontes.search_by_isbn(ISBN13, ISBN10) == []
        assert chamadas == 3
    finally:
        teste_liberado.set()

    assert [item.source_id for item in await tentativa] == ["rest"]
    assert [item.source_id for item in await fontes.search_by_isbn(ISBN13, ISBN10)] == [
        "rest"
    ]
    assert chamadas == 4


async def test_cancelamento_da_busca_preserva_cancelamento_das_fontes() -> None:
    iniciada = asyncio.Event()
    cancelada = asyncio.Event()

    async def aguardar() -> None:
        iniciada.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelada.set()

    fontes = CatalogSources([FonteDeTeste("rest", aguardar)], failure_threshold=1)
    busca = asyncio.create_task(fontes.search_by_isbn(ISBN13, ISBN10))
    await asyncio.wait_for(iniciada.wait(), timeout=1)
    busca.cancel()
    with pytest.raises(asyncio.CancelledError):
        await busca
    assert cancelada.is_set()
