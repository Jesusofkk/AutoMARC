"""Contrato base dos adaptadores VLM, parser JSON estrito e acesso ao cofre do SO.

Chaves de API VLM permanecem exclusivamente no cofre de credenciais do sistema
operacional (``keyring`` sob o serviço ``br.marcscanner.desktop.vlm``, idêntico ao
módulo Rust ``src-tauri/src/keyring.rs``). Variáveis de ambiente são aceitas
apenas como fallback de desenvolvimento.
"""

from __future__ import annotations

import base64
import json
import os
import re
from abc import ABC, abstractmethod
from typing import Any, Literal

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from app.marc.isbn import normalize_isbn

try:
    import keyring as _keyring  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - ambiente sem pacote keyring
    _keyring = None

KEYRING_SERVICE = "br.marcscanner.desktop.vlm"

VlmProviderId = Literal["gemini", "openai", "ollama"]

_PROVIDER_ALIASES: dict[str, VlmProviderId] = {
    "gemini": "gemini",
    "google": "gemini",
    "openai": "openai",
    "openai-compatible": "openai",
    "openai_compatible": "openai",
    "open_ai_compativel": "openai",
    "ollama": "ollama",
}

_KEYRING_ACCOUNTS: dict[VlmProviderId, str | None] = {
    "gemini": "gemini",
    "openai": "openai-compatible",
    "ollama": None,
}

_ENV_DEV_FALLBACKS: dict[VlmProviderId, tuple[str, ...]] = {
    "gemini": ("GEMINI_API_KEY",),
    "openai": ("VLM_OPENAI_API_KEY", "OPENAI_API_KEY"),
    "ollama": (),
}

_FENCE_RE = re.compile(r"^\s*```(?:json)?\s*(.*?)\s*```\s*$", re.DOTALL | re.IGNORECASE)

VLM_RESPONSE_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "title": {"type": ["string", "null"]},
        "subtitle": {"type": ["string", "null"]},
        "authors": {"type": "array", "items": {"type": "string"}},
        "publisher": {"type": ["string", "null"]},
        "edition": {"type": ["string", "null"]},
        "isbn": {"type": ["string", "null"]},
        "confidence": {"type": "number", "minimum": 0.0, "maximum": 1.0},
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
    "additionalProperties": False,
}

BOOK_COVER_SYSTEM_PROMPT = (
    "Você é um catalogador bibliotecário especialista em identificação de capas de livros "
    "para catalogação MARC 21. Extraia os metadados visíveis na imagem e responda "
    "EXCLUSIVAMENTE com um objeto JSON estrito contendo exatamente as chaves: "
    "title, subtitle, authors, publisher, edition, isbn, confidence. "
    "Use null para campos ausentes, lista vazia [] para authors se não houver autor visível, "
    "e confidence entre 0.0 e 1.0. Nunca adicione texto explicativo fora do JSON."
)

BOOK_COVER_USER_PROMPT = (
    "Analise a capa deste livro e retorne apenas o JSON estrito com: "
    '{"title": string|null, "subtitle": string|null, "authors": string[], '
    '"publisher": string|null, "edition": string|null, "isbn": string|null, "confidence": number}.'
)


class VlmError(Exception):
    """Exceção base para falhas na camada VLM."""


class VlmConfigurationError(VlmError):
    """Levantada quando o provedor VLM não está configurado corretamente."""


class VlmTimeoutError(VlmError):
    """Levantada quando a requisição ao provedor VLM excede o tempo limite."""


class VlmResponseError(VlmError):
    """Levantada quando o provedor VLM retorna erro HTTP ou JSON fora do contrato."""


class VlmMetadata(BaseModel):
    """Contrato estrito da saída JSON dos adaptadores VLM (ARCHITECTURE.md §4.3)."""

    model_config = ConfigDict(extra="forbid")

    title: str | None = None
    subtitle: str | None = None
    authors: list[str] = Field(default_factory=list)
    publisher: str | None = None
    edition: str | None = None
    isbn: str | None = None
    confidence: float = Field(default=0.0, ge=0.0, le=1.0)

    @field_validator("title", "subtitle", "publisher", "edition", mode="before")
    @classmethod
    def _clean_optional_text(cls, value: Any) -> str | None:
        if value is None:
            return None
        if not isinstance(value, str):
            raise TypeError("Campo textual do VLM deve ser string ou null.")
        cleaned = value.strip()
        return cleaned or None

    @field_validator("authors", mode="before")
    @classmethod
    def _clean_authors(cls, value: Any) -> list[str]:
        if value is None:
            return []
        if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
            raise ValueError("O campo authors deve ser uma lista de strings.")
        return [item.strip() for item in value if item.strip()]

    @field_validator("isbn", mode="before")
    @classmethod
    def _clean_isbn(cls, value: Any) -> str | None:
        if value is None:
            return None
        if not isinstance(value, str):
            raise TypeError("O campo isbn deve ser string ou null.")
        cleaned = value.strip()
        if not cleaned:
            return None
        try:
            isbn13, _ = normalize_isbn(cleaned)
            return isbn13
        except ValueError:
            return None


class VlmConnectionStatus(BaseModel):
    """Resultado do teste de conectividade com o provedor VLM configurado."""

    ok: bool
    provider: VlmProviderId
    model: str
    message: str
    latency_ms: int | None = None


def normalize_provider_name(provider: str) -> VlmProviderId:
    """Normaliza o identificador do provedor VLM para ``gemini``, ``openai`` ou ``ollama``."""
    normalized = _PROVIDER_ALIASES.get(provider.strip().casefold())
    if normalized is None:
        raise VlmConfigurationError(
            "Provedor VLM desconhecido. Utilize 'gemini', 'openai' ou 'ollama'."
        )
    return normalized


def encode_image_base64(image_bytes: bytes) -> str:
    """Codifica bytes de imagem em string Base64 ASCII."""
    return base64.b64encode(image_bytes).decode("ascii")


def parse_vlm_json_response(raw_text: str) -> VlmMetadata:
    """Valida a resposta textual do VLM contra o contrato JSON estrito ``VlmMetadata``."""
    text = raw_text.strip()
    if not text:
        raise VlmResponseError("O provedor VLM retornou uma resposta vazia.")

    fence_match = _FENCE_RE.match(text)
    if fence_match:
        text = fence_match.group(1).strip()

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        raise VlmResponseError(
            "A resposta do provedor VLM não é um JSON estrito válido."
        ) from exc

    if not isinstance(parsed, dict):
        raise VlmResponseError(
            "A resposta do provedor VLM deve ser um objeto JSON com metadados do livro."
        )

    try:
        return VlmMetadata.model_validate(parsed)
    except ValidationError as exc:
        raise VlmResponseError(
            "O JSON retornado pelo provedor VLM não segue o contrato esperado."
        ) from exc


def resolve_vlm_api_key(provider: str) -> str | None:
    """Obtém a chave VLM do cofre do SO (keyring) com fallback de ambiente para dev."""
    canonical = normalize_provider_name(provider)
    account = _KEYRING_ACCOUNTS[canonical]
    if account is None:
        return None

    # 1. Caminho de produção: cofre de credenciais do sistema operacional
    if _keyring is not None:
        try:
            stored = _keyring.get_password(KEYRING_SERVICE, account)
            if isinstance(stored, str) and stored.strip():
                return stored.strip()
        except (OSError, RuntimeError, ValueError):
            # Falha no backend de keyring do ambiente segue para o fallback de dev
            stored = None

    # 2. Fallback exclusivo de desenvolvimento via variável de ambiente
    for env_name in _ENV_DEV_FALLBACKS[canonical]:
        env_value = os.environ.get(env_name, "").strip()
        if env_value:
            return env_value
    return None


def store_vlm_api_key(provider: str, api_key: str) -> None:
    """Armazena a chave VLM no cofre de credenciais do SO (keyring)."""
    canonical = normalize_provider_name(provider)
    account = _KEYRING_ACCOUNTS[canonical]
    if account is None:
        raise VlmConfigurationError("O provedor Ollama local não utiliza chave de API.")

    cleaned = api_key.strip()
    if not cleaned or any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise VlmConfigurationError("Informe uma chave VLM válida.")

    if _keyring is None:
        raise VlmConfigurationError(
            "Biblioteca keyring indisponível no sidecar Python para gravar no cofre do SO."
        )
    try:
        _keyring.set_password(KEYRING_SERVICE, account, cleaned)
    except Exception as exc:
        raise VlmConfigurationError(
            "Não foi possível armazenar a chave VLM no cofre de credenciais do sistema."
        ) from exc


def delete_vlm_api_key(provider: str) -> None:
    """Remove a chave VLM do cofre de credenciais do SO (keyring)."""
    canonical = normalize_provider_name(provider)
    account = _KEYRING_ACCOUNTS[canonical]
    if account is None:
        return
    if _keyring is None:
        raise VlmConfigurationError(
            "Biblioteca keyring indisponível no sidecar Python para acessar o cofre do SO."
        )
    try:
        _keyring.delete_password(KEYRING_SERVICE, account)
    except Exception as exc:
        # Ignora ausência prévia da credencial no cofre
        if exc.__class__.__name__ == "PasswordDeleteError":
            return
        raise VlmConfigurationError(
            "Não foi possível remover a chave VLM do cofre de credenciais do sistema."
        ) from exc


def has_vlm_api_key(provider: str) -> bool:
    """Indica se existe chave configurada no cofre do SO ou fallback de dev."""
    canonical = normalize_provider_name(provider)
    if canonical == "ollama":
        return True
    return resolve_vlm_api_key(canonical) is not None


class VlmAdapter(ABC):
    """Interface base assíncrona para provedores VLM via httpx."""

    provider_id: VlmProviderId
    model: str
    timeout: float

    def __init__(
        self,
        *,
        model: str,
        timeout: float = 20.0,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self.model = model
        self.timeout = timeout
        self._external_client = client

    async def _request(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: dict[str, Any] | None = None,
    ) -> httpx.Response:
        try:
            if self._external_client is not None:
                return await self._external_client.request(
                    method,
                    url,
                    headers=headers,
                    json=json_body,
                    timeout=self.timeout,
                )
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                return await client.request(
                    method,
                    url,
                    headers=headers,
                    json=json_body,
                    timeout=self.timeout,
                )
        except httpx.TimeoutException as exc:
            raise VlmTimeoutError(
                f"Tempo limite excedido ao consultar o provedor VLM ({self.provider_id})."
            ) from exc
        except httpx.HTTPError as exc:
            raise VlmResponseError(
                f"Falha de rede ao comunicar com o provedor VLM ({self.provider_id})."
            ) from exc

    @abstractmethod
    async def extract_metadata(
        self,
        image_bytes: bytes,
        *,
        mime_type: str = "image/jpeg",
    ) -> VlmMetadata:
        """Extrai metadados bibliográficos estruturados a partir da imagem da capa."""

    @abstractmethod
    async def test_connection(self) -> VlmConnectionStatus:
        """Valida conectividade e credenciais do provedor sem expor segredos."""
