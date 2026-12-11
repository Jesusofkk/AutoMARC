"""Testes dos adaptadores VLM (Gemini, OpenAI-compatible e Ollama) com mocks httpx."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import httpx
import pytest

from app.vision import vlm_adapter as vlm_mod
from app.vision.gemini_adapter import GeminiVlmAdapter
from app.vision.ollama_adapter import OllamaVlmAdapter
from app.vision.openai_adapter import OpenAiVlmAdapter
from app.vision.vlm_adapter import (
    KEYRING_SERVICE,
    VlmConfigurationError,
    VlmResponseError,
    VlmTimeoutError,
    delete_vlm_api_key,
    parse_vlm_json_response,
    resolve_vlm_api_key,
    store_vlm_api_key,
)

VALID_VLM_JSON = {
    "title": "Dom Casmurro",
    "subtitle": None,
    "authors": ["Machado de Assis"],
    "publisher": "Penguin-Companhia",
    "edition": "1ª ed.",
    "isbn": "978-85-63560-00-1",
    "confidence": 0.92,
}


def test_parse_vlm_json_response_aceita_json_estrito_e_markdown_fence() -> None:
    metadata = parse_vlm_json_response(json.dumps(VALID_VLM_JSON))
    assert metadata.title == "Dom Casmurro"
    assert metadata.subtitle is None
    assert metadata.authors == ["Machado de Assis"]
    assert metadata.publisher == "Penguin-Companhia"
    assert metadata.edition == "1ª ed."
    assert metadata.confidence == pytest.approx(0.92)
    assert metadata.isbn == "9788563560001"

    invalid_isbn = parse_vlm_json_response(
        json.dumps({**VALID_VLM_JSON, "isbn": "978-85-63560-00-9"})
    )
    assert invalid_isbn.isbn is None

    fenced = f"```json\n{json.dumps({**VALID_VLM_JSON, 'isbn': '0-306-40615-2'})}\n```"
    parsed_fenced = parse_vlm_json_response(fenced)
    assert parsed_fenced.isbn == "9780306406157"


def test_parse_vlm_json_response_rejeita_json_invalido_ou_campos_extras() -> None:
    with pytest.raises(VlmResponseError):
        parse_vlm_json_response("texto livre fora de json")

    with pytest.raises(VlmResponseError):
        parse_vlm_json_response(json.dumps({**VALID_VLM_JSON, "campo_extra": "proibido"}))

    with pytest.raises(VlmResponseError):
        parse_vlm_json_response(json.dumps({**VALID_VLM_JSON, "confidence": 1.8}))

    with pytest.raises(VlmResponseError):
        parse_vlm_json_response(json.dumps({**VALID_VLM_JSON, "authors": "string-em-vez-de-lista"}))


def test_keyring_tem_prioridade_sobre_variavel_de_ambiente(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    vault: dict[tuple[str, str], str] = {}

    fake_keyring = SimpleNamespace(
        get_password=lambda svc, acc: vault.get((svc, acc)),
        set_password=lambda svc, acc, val: vault.__setitem__((svc, acc), val),
        delete_password=lambda svc, acc: vault.pop((svc, acc), None),
    )
    monkeypatch.setattr(vlm_mod, "_keyring", fake_keyring)
    monkeypatch.setenv("GEMINI_API_KEY", "chave-dev-env")

    # Sem entrada no keyring -> usa fallback de dev
    assert resolve_vlm_api_key("gemini") == "chave-dev-env"

    # Gravando no cofre -> keyring prevalece sobre env
    store_vlm_api_key("gemini", "chave-cofre-so")
    assert vault[(KEYRING_SERVICE, "gemini")] == "chave-cofre-so"
    assert resolve_vlm_api_key("gemini") == "chave-cofre-so"

    # Remoção no cofre
    delete_vlm_api_key("gemini")
    assert (KEYRING_SERVICE, "gemini") not in vault
    assert resolve_vlm_api_key("gemini") == "chave-dev-env"

    # Chave com caractere de controle deve ser rejeitada
    with pytest.raises(VlmConfigurationError):
        store_vlm_api_key("gemini", "invalida\nquebra")


@pytest.mark.asyncio
async def test_gemini_adapter_extrai_json_estrito_e_usa_header_de_chave() -> None:
    captured_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(request)
        if request.method == "GET":
            return httpx.Response(200, json={"name": "models/gemini-2.0-flash"})
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": json.dumps(
                                        {**VALID_VLM_JSON, "isbn": "9788535902778"}
                                    )
                                }
                            ]
                        }
                    }
                ]
            },
        )

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        adapter = GeminiVlmAdapter(client=client, api_key="segredo-gemini-teste")
        metadata = await adapter.extract_metadata(b"\xff\xd8\xffcapa", mime_type="image/jpeg")
        status = await adapter.test_connection()

    assert metadata.title == "Dom Casmurro"
    assert metadata.authors == ["Machado de Assis"]
    assert metadata.isbn == "9788535902778"
    assert status.ok is True
    assert status.provider == "gemini"

    # Segurança: chave trafega apenas em cabeçalho HTTP, nunca na URL
    post_req = captured_requests[0]
    assert "segredo-gemini-teste" not in str(post_req.url)
    assert post_req.headers["x-goog-api-key"] == "segredo-gemini-teste"


@pytest.mark.asyncio
async def test_openai_adapter_extrai_metadados_e_trata_erros_http_e_timeout() -> None:
    def ok_handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer segredo-openai"
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "gpt-4o-mini"}]})
        body = json.loads(request.content.decode("utf-8"))
        assert body["response_format"] == {"type": "json_object"}
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "title": "Capitães da Areia",
                                    "subtitle": None,
                                    "authors": ["Jorge Amado"],
                                    "publisher": "Companhia das Letras",
                                    "edition": None,
                                    "isbn": None,
                                    "confidence": 0.89,
                                }
                            )
                        }
                    }
                ]
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(ok_handler)) as client:
        adapter = OpenAiVlmAdapter(
            base_url="https://openrouter.ai/api/v1",
            model="gpt-4o-mini",
            client=client,
            api_key="segredo-openai",
        )
        metadata = await adapter.extract_metadata(b"img-bytes", mime_type="image/png")
        conn = await adapter.test_connection()

    assert metadata.title == "Capitães da Areia"
    assert metadata.authors == ["Jorge Amado"]
    assert conn.ok is True

    # Timeout vira VlmTimeoutError
    def timeout_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("tempo esgotado", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(timeout_handler)) as client:
        adapter = OpenAiVlmAdapter(client=client, api_key="segredo-openai")
        with pytest.raises(VlmTimeoutError):
            await adapter.extract_metadata(b"img-bytes")

    # Erro HTTP 401 vira VlmResponseError sem vazar chave
    def auth_err_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": "invalid key"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(auth_err_handler)) as client:
        adapter = OpenAiVlmAdapter(client=client, api_key="segredo-nao-vazar")
        with pytest.raises(VlmResponseError) as exc_info:
            await adapter.extract_metadata(b"img-bytes")
        assert "segredo-nao-vazar" not in str(exc_info.value)


@pytest.mark.asyncio
async def test_ollama_adapter_local_qwen25vl_sem_chave() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "qwen2.5vl:latest"}]})
        payload = json.loads(request.content.decode("utf-8"))
        assert payload["model"] == "qwen2.5vl"
        assert payload["stream"] is False
        assert isinstance(payload["format"], dict)
        return httpx.Response(
            200,
            json={
                "message": {
                    "role": "assistant",
                    "content": json.dumps(
                        {
                            "title": "A Hora da Estrela",
                            "subtitle": None,
                            "authors": ["Clarice Lispector"],
                            "publisher": "Rocco",
                            "edition": None,
                            "isbn": "9788532530837",
                            "confidence": 0.94,
                        }
                    ),
                }
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        adapter = OllamaVlmAdapter(client=client)
        metadata = await adapter.extract_metadata(b"img-bytes")
        status = await adapter.test_connection()

    assert metadata.title == "A Hora da Estrela"
    assert metadata.authors == ["Clarice Lispector"]
    assert metadata.publisher == "Rocco"
    assert metadata.isbn == "9788532530837"
    assert status.ok is True
    assert "qwen2.5vl" in status.message


@pytest.mark.asyncio
async def test_gemini_sem_chave_levanta_erro_configuracao(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setattr(vlm_mod, "_keyring", SimpleNamespace(get_password=MagicMock(return_value=None)))

    adapter = GeminiVlmAdapter()
    with pytest.raises(VlmConfigurationError, match="cofre"):
        await adapter.extract_metadata(b"img-bytes")
