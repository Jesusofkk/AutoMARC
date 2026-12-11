"""Validação das credenciais efêmeras e da origem da WebView."""

from __future__ import annotations

from collections.abc import Collection
from secrets import compare_digest

from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp

TOKEN_HEADER = "X-Local-Token"
TAURI_ORIGINS = frozenset({"tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"})
TAURI_DEV_ORIGIN = "http://localhost:1420"


class LocalAuthMiddleware(BaseHTTPMiddleware):
    def __init__(self, app: ASGIApp, *, local_token: str, origins: Collection[str]) -> None:
        super().__init__(app)
        self._token = local_token.encode("ascii")
        self._origins = frozenset(origins)

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        origins = request.headers.getlist("origin")
        if len(origins) != 1 or origins[0] not in self._origins:
            return JSONResponse({"detail": "Origem não autorizada."}, status_code=403)

        tokens = request.headers.getlist(TOKEN_HEADER)
        if len(tokens) != 1 or not compare_digest(tokens[0].encode("latin-1"), self._token):
            return JSONResponse({"detail": "Token local inválido ou ausente."}, status_code=401)

        return await call_next(request)
