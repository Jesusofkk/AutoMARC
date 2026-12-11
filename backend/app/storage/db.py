"""Armazenamento SQLite para consultas de catálogo, sessões e itens do lote."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from time import time
from types import TracebackType
from typing import Any, Self
from uuid import uuid4

import aiosqlite

_SCHEMA = """
CREATE TABLE IF NOT EXISTS lookup_cache (
    cache_key TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lookup_cache_expires_at ON lookup_cache(expires_at);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS batch_items (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    isbn TEXT,
    title TEXT NOT NULL,
    marc_json TEXT NOT NULL,
    provenance_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_batch_items_session_created_at ON batch_items(session_id, created_at);
"""

LookupPayload = dict[str, Any] | list[Any]


@dataclass(frozen=True, slots=True)
class Session:
    id: str
    name: str
    created_at: int


@dataclass(frozen=True, slots=True)
class BatchItem:
    id: str
    session_id: str
    isbn: str | None
    title: str
    marc_json: dict[str, Any]
    provenance_json: dict[str, Any]
    created_at: int


def _batch_item(row: aiosqlite.Row) -> BatchItem:
    return BatchItem(
        id=row["id"],
        session_id=row["session_id"],
        isbn=row["isbn"],
        title=row["title"],
        marc_json=json.loads(row["marc_json"]),
        provenance_json=json.loads(row["provenance_json"]),
        created_at=row["created_at"],
    )


class Database:
    """Abre o banco sob demanda e serializa operações na conexão compartilhada."""

    def __init__(self, path: str | Path) -> None:
        self._path = path
        self._connection: aiosqlite.Connection | None = None
        self._lock = asyncio.Lock()

    async def __aenter__(self) -> Self:
        await self.initialize()
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.close()

    async def initialize(self) -> None:
        """Abre a conexão e cria o schema se necessário."""

        async with self._lock:
            await self._open()

    async def close(self) -> None:
        """Fecha a conexão quando o sidecar encerra."""

        async with self._lock:
            if self._connection is not None:
                connection = self._connection
                self._connection = None
                await connection.close()

    async def _open(self) -> aiosqlite.Connection:
        if self._connection is None:
            opening = asyncio.ensure_future(aiosqlite.connect(self._path, isolation_level=None))
            try:
                connection = await asyncio.shield(opening)
            except asyncio.CancelledError:
                connection = await opening
                await connection.close()
                raise
            try:
                connection.row_factory = aiosqlite.Row
                pragma = await connection.execute("PRAGMA foreign_keys = ON")
                await pragma.close()
                schema = await connection.executescript(_SCHEMA)
                await schema.close()
            except BaseException:
                await connection.close()
                raise
            self._connection = connection
        return self._connection

    @asynccontextmanager
    async def _locked_connection(self) -> AsyncIterator[aiosqlite.Connection]:
        async with self._lock:
            yield await self._open()

    async def get_cached_lookup(self, cache_key: str) -> LookupPayload | None:
        async with self._locked_connection() as connection, connection.execute(
            "SELECT payload_json FROM lookup_cache WHERE cache_key = ? AND expires_at > ?",
            (cache_key, int(time())),
        ) as cursor:
            row = await cursor.fetchone()
        return json.loads(row["payload_json"]) if row is not None else None

    async def set_cached_lookup(
        self, cache_key: str, payload: LookupPayload, *, ttl_seconds: int
    ) -> None:
        if ttl_seconds < 0:
            raise ValueError("O prazo de validade do cache deve ser maior ou igual a zero.")
        payload_json = json.dumps(payload, ensure_ascii=False, allow_nan=False)
        async with self._locked_connection() as connection:
            now = int(time())
            cursor = await connection.execute(
                """
                INSERT INTO lookup_cache (cache_key, payload_json, created_at, expires_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(cache_key) DO UPDATE SET
                    payload_json = excluded.payload_json,
                    created_at = excluded.created_at,
                    expires_at = excluded.expires_at
                """,
                (cache_key, payload_json, now, now + ttl_seconds),
            )
            await cursor.close()

    async def purge_expired_cache(self) -> int:
        async with self._locked_connection() as connection, connection.execute(
            "DELETE FROM lookup_cache WHERE expires_at <= ?", (int(time()),)
        ) as cursor:
            return cursor.rowcount

    async def create_session(self, name: str) -> Session:
        session = Session(id=uuid4().hex, name=name, created_at=int(time()))
        async with self._locked_connection() as connection, connection.execute(
            "INSERT INTO sessions (id, name, created_at) VALUES (?, ?, ?)",
            (session.id, session.name, session.created_at),
        ):
            return session

    async def get_session(self, session_id: str) -> Session | None:
        async with self._locked_connection() as connection, connection.execute(
            "SELECT id, name, created_at FROM sessions WHERE id = ?", (session_id,)
        ) as cursor:
            row = await cursor.fetchone()
        return Session(*row) if row is not None else None

    async def list_sessions(self) -> list[Session]:
        async with self._locked_connection() as connection, connection.execute(
            "SELECT id, name, created_at FROM sessions ORDER BY created_at, rowid"
        ) as cursor:
            return [Session(*row) for row in await cursor.fetchall()]

    async def delete_session(self, session_id: str) -> bool:
        async with self._locked_connection() as connection, connection.execute(
            "DELETE FROM sessions WHERE id = ?", (session_id,)
        ) as cursor:
            return cursor.rowcount > 0

    async def add_batch_item(
        self,
        session_id: str,
        *,
        isbn: str | None = None,
        title: str,
        marc_json: dict[str, Any],
        provenance_json: dict[str, Any],
    ) -> tuple[BatchItem, int]:
        """Retorna o item criado e o tamanho do lote na mesma transação."""

        item = BatchItem(uuid4().hex, session_id, isbn, title, marc_json, provenance_json, int(time()))
        values = (
            item.id,
            item.session_id,
            item.isbn,
            item.title,
            json.dumps(item.marc_json, ensure_ascii=False, allow_nan=False),
            json.dumps(item.provenance_json, ensure_ascii=False, allow_nan=False),
            item.created_at,
        )
        async with self._locked_connection() as connection:
            try:
                async with connection.execute("BEGIN IMMEDIATE"), connection.execute(
                    """
                    INSERT INTO batch_items (id, session_id, isbn, title, marc_json,
                                             provenance_json, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    values,
                ), connection.execute(
                    "SELECT COUNT(*) FROM batch_items WHERE session_id = ?", (session_id,)
                ) as cursor:
                    row = await cursor.fetchone()
                    assert row is not None
                    count: int = row[0]
                await connection.commit()
            except BaseException:
                await connection.rollback()
                raise
        return item, count

    async def get_batch_item(self, item_id: str) -> BatchItem | None:
        async with self._locked_connection() as connection, connection.execute(
            "SELECT * FROM batch_items WHERE id = ?", (item_id,)
        ) as cursor:
            row = await cursor.fetchone()
        return _batch_item(row) if row is not None else None

    async def list_batch_items(self, session_id: str) -> list[BatchItem]:
        async with self._locked_connection() as connection, connection.execute(
            "SELECT * FROM batch_items WHERE session_id = ? ORDER BY created_at, rowid",
            (session_id,),
        ) as cursor:
            return [_batch_item(row) for row in await cursor.fetchall()]

    async def get_batch_items(self, item_ids: Sequence[str]) -> list[BatchItem]:
        """Recupera os itens encontrados na ordem dos identificadores solicitados."""

        async with self._locked_connection() as connection, connection.execute(
            """
            SELECT batch_items.*
            FROM json_each(?) AS requested
            JOIN batch_items ON batch_items.id = requested.value
            ORDER BY requested.key
            """,
            (json.dumps(list(item_ids)),),
        ) as cursor:
            return [_batch_item(row) for row in await cursor.fetchall()]

    async def delete_batch_item(self, item_id: str) -> bool:
        async with self._locked_connection() as connection, connection.execute(
            "DELETE FROM batch_items WHERE id = ?", (item_id,)
        ) as cursor:
            return cursor.rowcount > 0
