"""Adaptador VLM para execução local offline via Ollama (ex.: qwen2.5vl)."""

from __future__ import annotations

import os
import time
from typing import Any

import httpx

from app.vision.vlm_adapter import (
    BOOK_COVER_SYSTEM_PROMPT,
    BOOK_COVER_USER_PROMPT,
    VLM_RESPONSE_JSON_SCHEMA,
    VlmAdapter,
    VlmConnectionStatus,
    VlmMetadata,
    VlmResponseError,
    encode_image_base64,
    parse_vlm_json_response,
)

DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434"
DEFAULT_OLLAMA_MODEL = "qwen2.5vl"


class OllamaVlmAdapter(VlmAdapter):
    """Adaptador assíncrono para servidor Ollama local com saída estruturada JSON."""

    provider_id = "ollama"

    def __init__(
        self,
        *,
        model: str | None = None,
        base_url: str | None = None,
        timeout: float = 30.0,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        resolved_model = (
            model or os.environ.get("OLLAMA_MODEL") or DEFAULT_OLLAMA_MODEL
        ).strip()
        super().__init__(model=resolved_model, timeout=timeout, client=client)
        self.base_url = (
            base_url or os.environ.get("OLLAMA_BASE_URL") or DEFAULT_OLLAMA_BASE_URL
        ).rstrip("/")

    async def extract_metadata(
        self,
        image_bytes: bytes,
        *,
        mime_type: str = "image/jpeg",
    ) -> VlmMetadata:
        _ = mime_type  # Ollama /api/chat recebe apenas o payload base64 da imagem
        url = f"{self.base_url}/api/chat"
        payload: dict[str, Any] = {
            "model": self.model,
            "stream": False,
            "format": VLM_RESPONSE_JSON_SCHEMA,
            "options": {"temperature": 0},
            "messages": [
                {"role": "system", "content": BOOK_COVER_SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": BOOK_COVER_USER_PROMPT,
                    "images": [encode_image_base64(image_bytes)],
                },
            ],
        }

        response = await self._request("POST", url, json_body=payload)
        if response.status_code >= 400:
            raise VlmResponseError(
                f"Servidor Ollama recusou a requisição (HTTP {response.status_code})."
            )

        try:
            body = response.json()
            raw_text = body["message"]["content"]
            if not isinstance(raw_text, str):
                raise TypeError("Conteúdo retornado pelo Ollama não é textual.")
        except (ValueError, KeyError, TypeError) as exc:
            raise VlmResponseError(
                "Estrutura de resposta inesperada retornada pelo servidor Ollama."
            ) from exc

        return parse_vlm_json_response(raw_text)

    async def test_connection(self) -> VlmConnectionStatus:
        url = f"{self.base_url}/api/tags"
        started = time.perf_counter()
        response = await self._request("GET", url)
        latency_ms = int((time.perf_counter() - started) * 1000)

        if response.status_code != 200:
            return VlmConnectionStatus(
                ok=False,
                provider="ollama",
                model=self.model,
                message=f"Ollama respondeu com HTTP {response.status_code} em {self.base_url}.",
                latency_ms=latency_ms,
            )

        try:
            body = response.json()
            models = body.get("models", [])
            names = [
                str(entry.get("name", ""))
                for entry in models
                if isinstance(entry, dict)
            ]
        except ValueError:
            names = []

        target = self.model.casefold()
        found = any(
            name.casefold() == target or name.casefold().startswith(f"{target}:")
            for name in names
        )
        if found:
            return VlmConnectionStatus(
                ok=True,
                provider="ollama",
                model=self.model,
                message=f"Ollama local acessível e modelo '{self.model}' disponível.",
                latency_ms=latency_ms,
            )
        return VlmConnectionStatus(
            ok=True,
            provider="ollama",
            model=self.model,
            message=(
                f"Ollama local acessível em {self.base_url}, mas o modelo '{self.model}' "
                "ainda não foi baixado (execute: ollama pull qwen2.5vl)."
            ),
            latency_ms=latency_ms,
        )
