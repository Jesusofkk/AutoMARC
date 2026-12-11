from io import BytesIO

import pytest
from pymarc import Field, MARCReader, Record, parse_xml_to_array  # type: ignore[import-untyped]

from app.marc.export import export_records, record_from_dict


def _record(identifier: str, title: str) -> Record:
    record = Record(leader="00000nam  2200000   4500")
    record.add_field(
        Field(tag="001", data=identifier),
        Field(tag="245", indicators=["0", " "], subfields=["a", title, "b", "2ª edição"]),
    )
    return record


def test_batch_iso2709_recomputes_offsets_in_utf8() -> None:
    first = _record("1", "Machado de Assis")
    second = _record("2", "O coração de José")
    data = export_records(iter([first, second]), "mrc")
    parsed = list(MARCReader(data))
    assert [record["001"].data for record in parsed] == ["1", "2"]
    assert parsed[1]["245"]["a"] == "O coração de José"
    assert parsed[1]["245"]["b"] == "2ª edição"
    assert all(record.leader[9] == "a" for record in parsed)
    assert second.leader[9] == " "


def test_marcxml_collection_preserves_order_and_escapes_content() -> None:
    data = export_records([_record("1", "Ciência & arte"), _record("2", "Prática < teoria")], "xml")
    assert b"http://www.loc.gov/MARC21/slim" in data
    assert b"&amp;" in data and b"&lt;" in data
    records = parse_xml_to_array(BytesIO(data), strict=True)
    assert [record["245"]["a"] for record in records] == ["Ciência & arte", "Prática < teoria"]
    assert records[1].leader[9] == "a"


def test_mrk_has_doubled_record_break_and_blank_indicator() -> None:
    legacy = _record("1", "José").as_marc()
    text = export_records([legacy, _record("2", "João")], "mrk").decode("utf-8")
    assert text.count("=LDR  ") == 2
    assert "=245  0\\$aJosé$b2ª edição\r\n\r\n=LDR  " in text
    assert "=245  0\\$aJoão$b2ª edição\r\n" in text


def test_json_roundtrip_normalizes_encoding() -> None:
    payload = _record("1", "Água-viva").as_dict()
    restored = record_from_dict(payload)
    assert restored["245"]["a"] == "Água-viva"
    assert restored.leader[9] == "a"
    assert payload["leader"][9] == " "


@pytest.mark.parametrize("payload", [{}, {"leader": "inválido", "fields": []}, {"leader": " " * 24, "fields": [{}]}])
def test_invalid_json_reports_portuguese_error(payload: dict) -> None:
    with pytest.raises(ValueError, match="Representação JSON de registro MARC inválida"):
        record_from_dict(payload)


def test_rejects_records_that_cannot_be_serialized_as_iso2709() -> None:
    with pytest.raises(ValueError, match="Registro MARC sem campos"):
        export_records([Record()], "mrc")
    with pytest.raises(ValueError, match="limites do formato ISO 2709"):
        export_records([_record("1", "é" * 5000)], "mrc")
