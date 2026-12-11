"""Inicialização da API local e do servidor efêmero do sidecar."""

from __future__ import annotations

import json
import os
import socket
from collections.abc import AsyncIterator, Iterable
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import uvicorn
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from starlette.responses import JSONResponse

from app.api.auth import (
    TAURI_DEV_ORIGIN,
    TAURI_ORIGINS,
    TOKEN_HEADER,
    LocalAuthMiddleware,
)
from app.api.routes import LocalServices, router
from app.sources import (
    CatalogSource,
    CatalogSources,
    CBLSource,
    GoogleBooksSource,
    LibraryOfCongressSource,
    OpenLibrarySource,
)
from app.storage.db import Database

HOST = "127.0.0.1"


def _database_path() -> Path:
    if configured_path := os.environ.get("MARC_SCANNER_DB_PATH"):
        return Path(configured_path)
    data_home = os.environ.get("LOCALAPPDATA") or os.environ.get("XDG_DATA_HOME")
    data_dir = Path(data_home) if data_home else Path.home() / ".local" / "share"
    return data_dir / "marc-scanner" / "catalogo.sqlite3"


def create_app(
    *,
    local_token: str | None = None,
    db_path: str | Path | None = None,
    sources: Iterable[CatalogSource] | None = None,
    allow_dev_origin: bool | None = None,
) -> FastAPI:
    """Cria a API usando o token fornecido pelo processo Tauri."""
    token = os.environ.get("MARC_SCANNER_LOCAL_TOKEN", "") if local_token is None else local_token
    if not token or not token.isascii() or not token.isprintable() or token.strip() != token:
        raise ValueError("Configure um token local ASCII válido em MARC_SCANNER_LOCAL_TOKEN.")

    development = (
        os.environ.get("MARC_SCANNER_DEV_ORIGIN") == "1"
        if allow_dev_origin is None
        else allow_dev_origin
    )
    origins = TAURI_ORIGINS | {TAURI_DEV_ORIGIN} if development else TAURI_ORIGINS
    path = db_path if db_path is not None else _database_path()
    configured_sources = tuple(sources) if sources is not None else None

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        if path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        async with Database(path) as database, httpx.AsyncClient() as client:
            sessions = await database.list_sessions()
            session = sessions[-1] if sessions else await database.create_session("Lote local")
            enabled = configured_sources if configured_sources is not None else (
                OpenLibrarySource(client),
                GoogleBooksSource(client, api_key=os.environ.get("GOOGLE_BOOKS_API_KEY")),
                CBLSource(client),
                LibraryOfCongressSource(client),
            )
            app.state.services = LocalServices(CatalogSources(enabled), database, session.id)
            yield

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(LocalAuthMiddleware, local_token=token, origins=origins)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=sorted(origins),
        allow_methods=["GET", "POST", "DELETE"],
        allow_headers=[TOKEN_HEADER, "Content-Type"],
        expose_headers=["Content-Disposition"],
    )

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_request: Request, exc: RequestValidationError) -> JSONResponse:
        fields = [".".join(map(str, error["loc"])) for error in exc.errors()]
        return JSONResponse({"detail": "Requisição inválida.", "campos": fields}, status_code=422)

    app.include_router(router)
    return app


def main() -> None:
    try:
        app = create_app()
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        listener.bind((HOST, 0))
        listener.listen()
        port = listener.getsockname()[1]
        config = uvicorn.Config(app, host=HOST, port=port, proxy_headers=False, access_log=False)
        print(json.dumps({"port": port}), flush=True)
        uvicorn.Server(config).run(sockets=[listener])


if __name__ == "__main__":
    main()
