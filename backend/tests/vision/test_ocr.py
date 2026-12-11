"""Testes do motor RapidOCR (ONNX mockado) e da heurística pós-OCR."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from app.vision import ocr as ocr_mod
from app.vision.ocr import (
    OcrBox,
    RapidOcrEngine,
    extract_book_query_from_boxes,
    extract_isbns_from_text,
)


def _box(x1: float, y1: float, x2: float, y2: float, text: str, conf: float = 0.94) -> OcrBox:
    return OcrBox(
        bbox=[[x1, y1], [x2, y1], [x2, y2], [x1, y2]],
        text=text,
        confidence=conf,
    )


def test_heuristica_pos_ocr_agrupa_titulo_autor_e_editora() -> None:
    boxes = [
        _box(40, 60, 420, 120, "Machado de Assis", 0.93),          # altura 60 -> autor
        _box(30, 180, 460, 290, "DOM", 0.97),                      # altura 110 -> título
        _box(30, 300, 460, 405, "CASMURRO", 0.96),                 # altura 105 -> título
        _box(120, 560, 380, 595, "Penguin-Companhia", 0.91),       # rodapé editorial
        _box(20, 10, 160, 32, "EDIÇÃO ESPECIAL", 0.95),            # ruído promocional
    ]

    query = extract_book_query_from_boxes(boxes)

    assert query.title == "DOM CASMURRO"
    assert query.author == "Machado de Assis"
    assert query.publisher == "Penguin-Companhia"
    assert query.is_sufficient is True
    assert query.mean_confidence >= 0.90


def test_heuristica_pos_ocr_baixa_confianca_marca_insuficiente() -> None:
    boxes = [
        _box(20, 40, 200, 95, "C4p@ B0rr4da", 0.35),
        _box(30, 120, 180, 150, "Aut0r", 0.38),
    ]

    query = extract_book_query_from_boxes(boxes, min_confidence=0.60)

    assert query.is_sufficient is False
    assert query.mean_confidence < 0.60


def test_extract_isbns_from_text_normaliza_isbn10_e_isbn13_e_ignora_invalido() -> None:
    texto = (
        "ISBN 978-85-359-0277-8\n"
        "Edição anterior: ISBN-10 0-306-40615-2\n"
        "Código inválido: 978-85-359-0277-0\n"
        "Etiqueta interna: 7891234567895"
    )
    found = extract_isbns_from_text(texto)
    assert found == ["9788535902778", "9780306406157"]


def test_rapidocr_engine_formato_tupla_v1_mockado() -> None:
    mock_onnx = MagicMock(
        return_value=(
            [
                [[[20, 150], [450, 150], [450, 260], [20, 260]], "Grande Sertão: Veredas", 0.96],
                [[[80, 60], [380, 60], [380, 110], [80, 110]], "João Guimarães Rosa", 0.92],
                [[[110, 520], [360, 520], [360, 555], [110, 555]], "Companhia das Letras", 0.89],
            ],
            [0.12, 0.05, 0.08],
        )
    )
    engine = RapidOcrEngine(engine=mock_onnx)
    result = engine.run(b"fake-image-bytes")

    mock_onnx.assert_called_once()
    assert result.engine_available is True
    assert len(result.boxes) == 3
    assert result.query.title == "Grande Sertão: Veredas"
    assert result.query.author == "João Guimarães Rosa"
    assert result.query.publisher == "Companhia das Letras"
    assert result.query.is_sufficient is True


def test_rapidocr_engine_formato_objeto_v2_mockado() -> None:
    output_v2 = SimpleNamespace(
        boxes=[
            [[10, 100], [300, 100], [300, 200], [10, 200]],
            [[40, 250], [260, 250], [260, 290], [40, 290]],
            [[60, 420], [240, 420], [240, 445], [60, 445]],
        ],
        txts=["Vidas Secas", "por Graciliano Ramos", "Editora Record"],
        scores=[0.95, 0.90, 0.88],
    )
    engine = RapidOcrEngine(engine=MagicMock(return_value=output_v2))
    result = engine.run(b"fake-image")

    assert result.engine_available is True
    assert result.query.title == "Vidas Secas"
    assert result.query.author == "Graciliano Ramos"
    assert result.query.publisher == "Editora Record"
    assert result.query.is_sufficient is True


def test_rapidocr_engine_indisponivel_retorna_degradacao_graciosa(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ocr_mod, "_RapidOCR", None)
    engine = RapidOcrEngine()

    assert engine.is_available is False
    result = engine.run(b"qualquer-imagem")
    assert result.engine_available is False
    assert result.boxes == []
    assert result.query.is_sufficient is False
