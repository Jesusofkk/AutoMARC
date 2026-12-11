"""Testes da cascata de análise de visão e do endpoint autenticado POST /vision/analyze."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.api.main import create_app
from app.vision import analyze as analyze_mod
from app.vision import vlm_adapter as vlm_mod
from app.vision.analyze import analyze_cover_image
from app.vision.ocr import RapidOcrEngine
from app.vision.preprocess import encode_grayscale_png
from app.vision.vlm_adapter import (
    VlmConnectionStatus,
    VlmMetadata,
    VlmTimeoutError,
)

TOKEN = "token-efemero-visao-testes"
ORIGIN = "https://tauri.localhost"
HEADERS = {"Origin": ORIGIN, "X-Local-Token": TOKEN}


def _sharp_png(size: int = 32) -> bytes:
    matrix = [
        [255 if (x + y) % 2 == 0 else 0 for x in range(size)]
        for y in range(size)
    ]
    return encode_grayscale_png(matrix)


def _blurry_png(size: int = 32) -> bytes:
    return encode_grayscale_png([[128 for _ in range(size)] for _ in range(size)])


@pytest.mark.asyncio
async def test_cascata_para_na_camada_barcode_e_descarta_ean_nao_livro() -> None:
    ocr_mock = MagicMock()
    vlm_mock = MagicMock()
    vlm_mock.extract_metadata = AsyncMock()

    result = await analyze_cover_image(
        _sharp_png(),
        use_vlm=True,
        barcode_decoder=lambda _b: ["7891000100103", "0-306-40615-2"],
        ocr_engine=RapidOcrEngine(engine=ocr_mock),
        vlm_adapter=vlm_mock,
    )

    assert result.stage_used == "barcode"
    assert result.isbn_candidates == ["9780306406157"]
    assert result.ocr_query is None
    assert result.vlm_metadata is None
    ocr_mock.assert_not_called()
    vlm_mock.extract_metadata.assert_not_awaited()


@pytest.mark.asyncio
async def test_cascata_para_no_ocr_quando_confianca_suficiente() -> None:
    ocr_mock = MagicMock(
        return_value=(
            [
                [[[20, 120], [420, 120], [420, 220], [20, 220]], "Dom Casmurro", 0.96],
                [[[60, 40], [360, 40], [360, 88], [60, 88]], "Machado de Assis", 0.93],
                [[[100, 420], [320, 420], [320, 455], [100, 455]], "Penguin-Companhia", 0.90],
            ],
            [0.1],
        )
    )
    vlm_mock = MagicMock()
    vlm_mock.extract_metadata = AsyncMock()

    result = await analyze_cover_image(
        _sharp_png(),
        use_vlm=True,
        barcode_decoder=lambda _b: [],
        ocr_engine=RapidOcrEngine(engine=ocr_mock),
        vlm_adapter=vlm_mock,
    )

    assert result.stage_used == "ocr"
    assert result.ocr_query is not None
    assert result.ocr_query.title == "Dom Casmurro"
    assert result.ocr_query.author == "Machado de Assis"
    assert result.ocr_query.publisher == "Penguin-Companhia"
    assert result.vlm_metadata is None
    vlm_mock.extract_metadata.assert_not_awaited()


@pytest.mark.asyncio
async def test_cascata_escala_para_vlm_quando_ocr_insuficiente_e_use_vlm_true() -> None:
    ocr_mock = MagicMock(
        return_value=(
            [[[[10, 10], [100, 10], [100, 40], [10, 40]], "??", 0.30]],
            [0.05],
        )
    )
    expected_vlm = VlmMetadata(
        title="Memórias Póstumas de Brás Cubas",
        subtitle=None,
        authors=["Machado de Assis"],
        publisher="Antofágica",
        edition=None,
        isbn="9788535902778",
        confidence=0.95,
    )
    vlm_mock = MagicMock()
    vlm_mock.extract_metadata = AsyncMock(return_value=expected_vlm)

    result = await analyze_cover_image(
        _sharp_png(),
        use_vlm=True,
        barcode_decoder=lambda _b: [],
        ocr_engine=RapidOcrEngine(engine=ocr_mock),
        vlm_adapter=vlm_mock,
    )

    assert result.stage_used == "vlm"
    assert result.vlm_metadata == expected_vlm
    assert result.isbn_candidates == ["9788535902778"]
    vlm_mock.extract_metadata.assert_awaited_once()


@pytest.mark.asyncio
async def test_cascata_pula_ocr_em_imagem_borrada_e_nao_chama_vlm_se_desabilitado() -> None:
    ocr_mock = MagicMock()
    vlm_mock = MagicMock()
    vlm_mock.extract_metadata = AsyncMock()

    result = await analyze_cover_image(
        _blurry_png(),
        use_vlm=False,
        barcode_decoder=lambda _b: [],
        ocr_engine=RapidOcrEngine(engine=ocr_mock),
        vlm_adapter=vlm_mock,
    )

    assert result.stage_used == "none"
    assert result.is_blurry is True
    assert any("nitidez" in msg.casefold() for msg in result.warnings)
    ocr_mock.assert_not_called()
    vlm_mock.extract_metadata.assert_not_awaited()


@pytest.mark.asyncio
async def test_cascata_degrada_graciosamente_quando_vlm_da_timeout() -> None:
    ocr_mock = MagicMock(
        return_value=(
            [[[[10, 50], [250, 50], [250, 120], [10, 120]], "Capa Estilizada", 0.42]],
            [0.05],
        )
    )
    vlm_mock = MagicMock()
    vlm_mock.extract_metadata = AsyncMock(side_effect=VlmTimeoutError("Tempo limite excedido."))

    result = await analyze_cover_image(
        _sharp_png(),
        use_vlm=True,
        barcode_decoder=lambda _b: [],
        ocr_engine=RapidOcrEngine(engine=ocr_mock),
        vlm_adapter=vlm_mock,
    )

    assert result.stage_used == "ocr"
    assert result.vlm_metadata is None
    assert any("Tempo limite" in w for w in result.warnings)


def test_endpoint_post_vision_analyze_autenticado_e_contrato_http(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = create_app(local_token=TOKEN, db_path=tmp_path / "visao.sqlite3", sources=[])

    # Sem cabeçalhos de segurança local -> bloqueado (403/401)
    with TestClient(app) as unauth:
        resp_no_origin = unauth.post(
            "/vision/analyze",
            files={"image": ("capa.png", _sharp_png(), "image/png")},
        )
        assert resp_no_origin.status_code == 403

        resp_no_token = unauth.post(
            "/vision/analyze",
            headers={"Origin": ORIGIN},
            files={"image": ("capa.png", _sharp_png(), "image/png")},
        )
        assert resp_no_token.status_code == 401

    # Mock do decodificador zxing-cpp para simular leitura direta de barcode na API
    monkeypatch.setattr(
        analyze_mod,
        "decode_barcodes_with_zxing",
        lambda _bytes: ["9788535902778"],
    )

    with TestClient(app, headers=HEADERS) as client:
        ok = client.post(
            "/vision/analyze",
            files={"image": ("capa.png", _sharp_png(), "image/png")},
            data={"use_vlm": "false"},
        )
        assert ok.status_code == 200
        payload = ok.json()
        assert payload["isbn_candidates"] == ["9788535902778"]
        assert payload["stage_used"] == "barcode"
        assert payload["ocr_query"] is None
        assert payload["vlm_metadata"] is None

        # Arquivo inválido -> 422
        bad = client.post(
            "/vision/analyze",
            files={"image": ("invalido.bin", b"nao-imagem", "application/octet-stream")},
        )
        assert bad.status_code == 422

        # Sem imagem -> 422
        missing = client.post("/vision/analyze", data={"use_vlm": "false"})
        assert missing.status_code == 422


def test_endpoints_vlm_config_e_teste_conexao_via_keyring(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    vault: dict[tuple[str, str], str] = {}
    fake_keyring = SimpleNamespace(
        get_password=lambda svc, acc: vault.get((svc, acc)),
        set_password=lambda svc, acc, val: vault.__setitem__((svc, acc), val),
        delete_password=lambda svc, acc: vault.pop((svc, acc), None),
    )
    monkeypatch.setattr(vlm_mod, "_keyring", fake_keyring)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    fake_adapter = MagicMock()
    fake_adapter.test_connection = AsyncMock(
        return_value=VlmConnectionStatus(
            ok=True,
            provider="gemini",
            model="gemini-2.0-flash",
            message="Conexão validada com Google Gemini (gemini-2.0-flash).",
            latency_ms=42,
        )
    )
    monkeypatch.setattr("app.api.routes.create_vlm_adapter", lambda **_kw: fake_adapter)

    app = create_app(local_token=TOKEN, db_path=tmp_path / "vlm.sqlite3", sources=[])
    with TestClient(app, headers=HEADERS) as client:
        status_before = client.get("/vision/vlm/status", params={"provider": "gemini"})
        assert status_before.status_code == 200
        assert status_before.json() == {
            "provider": "gemini",
            "configured": False,
            "requires_key": True,
        }

        saved = client.post(
            "/vision/vlm/config",
            json={"provider": "gemini", "api_key": "chave-secreta-keyring"},
        )
        assert saved.status_code == 200
        assert saved.json()["configured"] is True
        # Nunca ecoa a chave na resposta
        assert "chave-secreta-keyring" not in saved.text

        tested = client.post("/vision/vlm/test", json={"provider": "gemini"})
        assert tested.status_code == 200
        assert tested.json()["ok"] is True

        removed = client.delete("/vision/vlm/config", params={"provider": "gemini"})
        assert removed.status_code == 200
        assert removed.json()["configured"] is False
