"""Adaptador VLM para a Google Gemini API via httpx com saída JSON estrita."""

from __future__ import annotations

import os
import time
from typing import Any

import httpx

from app.vision.vlm_adapter import (
    BOOK_COVER_SYSTEM_PROMPT,
    BOOK_COVER_USER_PROMPT,
    VlmAdapter,
    VlmConfigurationError,
    VlmConnectionStatus,
    VlmMetadata,
    VlmResponseError,
    encode_image_base64,
    parse_vlm_json_response,
    resolve_vlm_api_key,
)

DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
DEFAULT_GEMINI_MODEL = "gemini-2.0-flash"

# Schema no formato OpenAPI suportado pelo responseSchema do Gemini
_GEMINI_RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "title": {"type": "STRING", "nullable": True},
        "subtitle": {"type": "STRING", "nullable": True},
        "authors": {"type": "ARRAY", "items": {"type": "STRING"}},
        "publisher": {"type": "STRING", "nullable": True},
        "edition": {"type": "STRING", "nullable": True},
        "isbn": {"type": "STRING", "nullable": True},
        "confidence": {"type": "NUMBER"},
    },
    "required": [
        "title",
        "subtitle",
        "authors",
        "publisher",
        "edition",
        "isbn",
        "confidence",
    ],
}


class GeminiVlmAdapter(VlmAdapter):
    """Adaptador assíncrono para Google Gemini API usando chave do cofre do SO."""

    provider_id = "gemini"

    def __init__(
        self,
        *,
        model: str | None = None,
        base_url: str | None = None,
        timeout: float = 20.0,
        client: httpx.AsyncClient | None = None,
        api_key: str | None = None,
    ) -> None:
        resolved_model = (
            model or os.environ.get("VLM_GEMINI_MODEL") or DEFAULT_GEMINI_MODEL
        ).strip()
        super().__init__(model=resolved_model, timeout=timeout, client=client)
        self.base_url = (
            base_url or os.environ.get("VLM_GEMINI_BASE_URL") or DEFAULT_GEMINI_BASE_URL
        ).rstrip("/")
        self._explicit_api_key = api_key

    def _require_api_key(self) -> str:
        key = (
            self._explicit_api_key.strip()
            if self._explicit_api_key is not None
            else resolve_vlm_api_key("gemini")
        )
        if not key:
            raise VlmConfigurationError(
                "Chave da API Google Gemini não configurada no cofre de credenciais do sistema."
            )
        return key

    async def extract_metadata(
        self,
        image_bytes: bytes,
        *,
        mime_type: str = "image/jpeg",
    ) -> VlmMetadata:
        api_key = self._require_api_key()
        url = f"{self.base_url}/models/{self.model}:generateContent"
        # Envia a chave apenas em cabeçalho HTTP (nunca na query string)
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        }
        payload: dict[str, Any] = {
            "systemInstruction": {"parts": [{"text": BOOK_COVER_SYSTEM_PROMPT}]},
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"text": BOOK_COVER_USER_PROMPT},
                        {
                            "inlineData": {
                                "mimeType": mime_type,
                                "data": encode_image_base64(image_bytes),
                            }
                        },
                    ],
                }
            ],
            "generationConfig": {
                "temperature": 0.0,
                "responseMimeType": "application/json",
                "responseSchema": _GEMINI_RESPONSE_SCHEMA,
            },
        }

        response = await self._request("POST", url, headers=headers, json_body=payload)
        if response.status_code >= 400:
            raise VlmResponseError(
                f"API Google Gemini recusou a requisição (HTTP {response.status_code})."
            )

        try:
            body = response.json()
            candidates = body["candidates"]
            parts = candidates[0]["content"]["parts"]
            raw_text = "".join(
                part.get("text", "") for part in parts if isinstance(part, dict)
            )
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise VlmResponseError(
                "Estrutura de resposta inesperada retornada pela API Google Gemini."
            ) from exc

        return parse_vlm_json_response(raw_text)

    async def test_connection(self) -> VlmConnectionStatus:
        api_key = self._require_api_key()
        url = f"{self.base_url}/models/{self.model}"
        headers = {"x-goog-api-key": api_key}
        started = time.perf_counter()
        response = await self._request("GET", url, headers=headers)
        latency_ms = int((time.perf_counter() - started) * 1000)

        if response.status_code == 200:
            return VlmConnectionStatus(
                ok=True,
                provider="gemini",
                model=self.model,
                message=f"Conexão validada com Google Gemini ({self.model}).",
                latency_ms=latency_ms,
            )
        if response.status_code in (401, 403):
            return VlmConnectionStatus(
                ok=False,
                provider="gemini",
                model=self.model,
                message="Chave da API Google Gemini recusada (verifique as credenciais no cofre).",
                latency_ms=latency_ms,
            )
        return VlmConnectionStatus(
            ok=False,
            provider="gemini",
            model=self.model,
            message=f"Google Gemini retornou HTTP {response.status_code} ao testar o modelo {self.model}.",
            latency_ms=latency_ms,
        )
