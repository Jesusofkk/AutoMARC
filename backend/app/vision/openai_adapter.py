"""Adaptador VLM para endpoints OpenAI-compatible (OpenAI, OpenRouter, Groq, etc.)."""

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

DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"
DEFAULT_OPENAI_MODEL = "gpt-4o-mini"


class OpenAiVlmAdapter(VlmAdapter):
    """Adaptador assíncrono para APIs compatíveis com Chat Completions + Vision."""

    provider_id = "openai"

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
            model or os.environ.get("VLM_OPENAI_MODEL") or DEFAULT_OPENAI_MODEL
        ).strip()
        super().__init__(model=resolved_model, timeout=timeout, client=client)
        self.base_url = (
            base_url
            or os.environ.get("VLM_OPENAI_BASE_URL")
            or os.environ.get("OPENAI_BASE_URL")
            or DEFAULT_OPENAI_BASE_URL
        ).rstrip("/")
        self._explicit_api_key = api_key

    def _require_api_key(self) -> str:
        key = (
            self._explicit_api_key.strip()
            if self._explicit_api_key is not None
            else resolve_vlm_api_key("openai")
        )
        if not key:
            raise VlmConfigurationError(
                "Chave da API OpenAI-compatible não configurada no cofre de credenciais do sistema."
            )
        return key

    async def extract_metadata(
        self,
        image_bytes: bytes,
        *,
        mime_type: str = "image/jpeg",
    ) -> VlmMetadata:
        api_key = self._require_api_key()
        url = f"{self.base_url}/chat/completions"
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        }
        data_uri = f"data:{mime_type};base64,{encode_image_base64(image_bytes)}"
        payload: dict[str, Any] = {
            "model": self.model,
            "temperature": 0.0,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": BOOK_COVER_SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": BOOK_COVER_USER_PROMPT},
                        {"type": "image_url", "image_url": {"url": data_uri}},
                    ],
                },
            ],
        }

        response = await self._request("POST", url, headers=headers, json_body=payload)
        if response.status_code >= 400:
            raise VlmResponseError(
                f"Endpoint OpenAI-compatible recusou a requisição (HTTP {response.status_code})."
            )

        try:
            body = response.json()
            content = body["choices"][0]["message"]["content"]
            if isinstance(content, list):
                raw_text = "".join(
                    part.get("text", "") for part in content if isinstance(part, dict)
                )
            elif isinstance(content, str):
                raw_text = content
            else:
                raise TypeError("Conteúdo da resposta não é textual.")
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise VlmResponseError(
                "Estrutura de resposta inesperada retornada pelo endpoint OpenAI-compatible."
            ) from exc

        return parse_vlm_json_response(raw_text)

    async def test_connection(self) -> VlmConnectionStatus:
        api_key = self._require_api_key()
        url = f"{self.base_url}/models"
        headers = {"Authorization": f"Bearer {api_key}"}
        started = time.perf_counter()
        response = await self._request("GET", url, headers=headers)
        latency_ms = int((time.perf_counter() - started) * 1000)

        if response.status_code == 200:
            return VlmConnectionStatus(
                ok=True,
                provider="openai",
                model=self.model,
                message=f"Conexão validada com endpoint OpenAI-compatible ({self.model}).",
                latency_ms=latency_ms,
            )
        if response.status_code in (401, 403):
            return VlmConnectionStatus(
                ok=False,
                provider="openai",
                model=self.model,
                message="Chave OpenAI-compatible recusada (verifique as credenciais no cofre).",
                latency_ms=latency_ms,
            )
        return VlmConnectionStatus(
            ok=False,
            provider="openai",
            model=self.model,
            message=f"Endpoint OpenAI-compatible retornou HTTP {response.status_code}.",
            latency_ms=latency_ms,
        )
