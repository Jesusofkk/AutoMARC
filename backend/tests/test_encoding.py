"""Smoke test: fixtures MARC 21 (UTF-8, MARC-8, Latin-1) e inspecao de Leader[9].

Valida que o scaffold consegue:
- ler os tres arquivos .mrc;
- inspecionar Leader[9] para distinguir UTF-8 ('a') de MARC-8/Latin-1 (' ');
- decodificar o conteudo corretamente segun
  a declaracao de Leader[9] (Secao 8 da Arquitetura);
- instanciar os modelos Pydantic de contrato.
"""

from __future__ import annotations

import io
from pathlib import Path

import pytest

try:
    from pymarc import MARCReader  # type: ignore[import-not-found]
except ImportError as exc:  # pragma: no cover - pymarc instalado via uv
    raise pytest.skip("pymarc nao instalado") from exc

from app.models import EncodingDetection, HealthResponse  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def _bytes(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


def test_fixture_utf8_leader_and_content() -> None:
    data = _bytes("record_utf8.mrc")
    assert data[9:10] == b"a", "Leader[9] deve indicar UTF-8 ('a')"
    records = list(
        MARCReader(
            io.BytesIO(data),
            to_unicode=True,
            hide_utf8_warnings=True,
        )
    )
    assert len(records) == 1 and records[0] is not None
    campo = records[0].get_fields("245")
    assert campo, "registro UTF-8 deve conter campo 245"
    titulo = "".join(campo[0].get_subfields("a"))
    assert "Dom Casmurro" in titulo


def test_fixture_marc8_leader() -> None:
    data = _bytes("record_marc8.mrc")
    assert data[9:10] == b" ", "Leader[9] deve indicar MARC-8 (' ')"
    records = list(MARCReader(io.BytesIO(data), to_unicode=True))
    assert len(records) == 1 and records[0] is not None
    assert records[0].get_fields("245"), "registro MARC-8 deve conter campo 245"


def test_fixture_latin1_leader() -> None:
    data = _bytes("record_latin1.mrc")
    assert data[9:10] == b" ", "Leader[9] deve indicar nao-UTF-8 (' ') para Latin-1"
    # Decodificacao direta em Latin-1, pois Leader[9] != 'a'
    text = data.decode("latin-1")
    assert "Capit\u00f5los" in text, "conteudo Latin-1 deve estar decodavel como latin-1"


def test_encoding_detection_model() -> None:
    det = EncodingDetection(leader_position_9="a", encoding="utf-8")
    assert det.encoding == "utf-8"
    det8 = EncodingDetection(leader_position_9=" ", encoding="marc-8")
    assert det8.encoding == "marc-8"
    det1 = EncodingDetection(leader_position_9=" ", encoding="iso-8859-1")
    assert det1.encoding == "iso-8859-1"


def test_health_response_model() -> None:
    h = HealthResponse(
        status="ok",
        modules={"yaz_client": False, "onnx": False, "vlm": False},
    )
    assert h.status == "ok"
    assert h.modules["onnx"] is False
