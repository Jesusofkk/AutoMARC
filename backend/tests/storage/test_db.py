"""Testes do armazenamento persistente e das operações do lote."""

from __future__ import annotations

import asyncio
from pathlib import Path
from sqlite3 import IntegrityError

import pytest

from app.storage import BatchItem, Database


async def test_cache_expira_e_substitui_payload(monkeypatch: pytest.MonkeyPatch) -> None:
    now = 100
    monkeypatch.setattr("app.storage.db.time", lambda: now)
    async with Database(":memory:") as db:
        key = "isbn:9788535914849"
        assert await db.get_cached_lookup(key) is None

        await db.set_cached_lookup(key, [{"título": "Dom Casmurro"}], ttl_seconds=10)
        now = 109
        assert await db.get_cached_lookup(key) == [{"título": "Dom Casmurro"}]

        payload = {"título": "A edição revisada", "fontes": ["bn_br", "loc_sru"]}
        await db.set_cached_lookup(key, payload, ttl_seconds=10)
        await db.set_cached_lookup("sem-cache", [], ttl_seconds=0)
        assert await db.get_cached_lookup("sem-cache") is None
        now = 110
        assert await db.get_cached_lookup(key) == payload
        assert await db.purge_expired_cache() == 1

        now = 119
        assert await db.get_cached_lookup(key) is None
        assert await db.purge_expired_cache() == 1
        assert await db.purge_expired_cache() == 0
        with pytest.raises(ValueError, match="prazo de validade"):
            await db.set_cached_lookup(key, payload, ttl_seconds=-1)


async def test_armazena_sessoes_itens_e_procedencia_entre_conexoes(tmp_path: Path) -> None:
    path = tmp_path / "catálogo.sqlite3"
    record = {"leader": "00000nam a2200000 a 4500", "fields": [{"001": "123"}]}
    provenance = {"001": "bn_br", "245": "loc_sru"}
    async with Database(path) as db:
        await db.initialize()
        session = await db.create_session("Importação de dezembro")
        other_session = await db.create_session("Literatura")
        assert await db.list_sessions() == [session, other_session]
        assert await db.get_session(session.id) == session
        assert await db.get_session("inexistente") is None

        item, count = await db.add_batch_item(
            session.id,
            isbn="9788535914849",
            title="Edição catalográfica",
            marc_json=record,
            provenance_json=provenance,
        )
        assert count == 1
        assert item == BatchItem(
            id=item.id,
            session_id=session.id,
            isbn="9788535914849",
            title="Edição catalográfica",
            marc_json=record,
            provenance_json=provenance,
            created_at=item.created_at,
        )
        await db.set_cached_lookup("teste", {"título": item.title}, ttl_seconds=60)

    async with Database(path) as db:
        assert await db.get_cached_lookup("teste") == {"título": item.title}
        assert await db.get_batch_item(item.id) == item
        assert await db.list_batch_items(session.id) == [item]
        assert await db.list_batch_items(other_session.id) == []
        assert await db.delete_session(session.id)
        assert not await db.delete_session(session.id)
        assert await db.get_batch_item(item.id) is None
        assert await db.list_sessions() == [other_session]


async def test_lote_respeita_ordem_da_fila_e_dos_ids_do_exportador(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("app.storage.db.time", lambda: 100)
    async with Database(":memory:") as db:
        session = await db.create_session("Lote")
        first, first_count = await db.add_batch_item(
            session.id, title="Primeiro", marc_json={}, provenance_json={}
        )
        second, second_count = await db.add_batch_item(
            session.id, title="Segundo", marc_json={}, provenance_json={}
        )
        assert (first_count, second_count) == (1, 2)
        assert first.isbn is None
        assert await db.list_batch_items(session.id) == [first, second]
        assert await db.get_batch_items([second.id, "inexistente", first.id]) == [second, first]
        assert await db.get_batch_items([]) == []
        assert await db.delete_batch_item(first.id)
        assert not await db.delete_batch_item(first.id)
        assert await db.list_batch_items(session.id) == [second]


async def test_fk_invalida_reverte_transacao_e_preserva_conexao() -> None:
    async with Database(":memory:") as db:
        with pytest.raises(IntegrityError):
            await db.add_batch_item("inexistente", title="Órfão", marc_json={}, provenance_json={})
        assert await db.list_batch_items("inexistente") == []

        session = await db.create_session("Válida")
        item, count = await db.add_batch_item(
            session.id, title="Válido", marc_json={}, provenance_json={}
        )
        assert count == 1
        assert await db.list_batch_items(session.id) == [item]


async def test_insercoes_concorrentes_contam_itens_na_mesma_transacao(tmp_path: Path) -> None:
    path = tmp_path / "lote.sqlite3"
    async with Database(path) as first_db, Database(path) as second_db:
        session = await first_db.create_session("Concorrente")
        results = await asyncio.gather(
            first_db.add_batch_item(session.id, title="Um", marc_json={}, provenance_json={}),
            second_db.add_batch_item(session.id, title="Dois", marc_json={}, provenance_json={}),
        )

        assert sorted(count for _, count in results) == [1, 2]
        assert {item.id for item in await first_db.list_batch_items(session.id)} == {
            item.id for item, _ in results
        }
