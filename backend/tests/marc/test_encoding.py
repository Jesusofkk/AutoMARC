from pathlib import Path

import pytest
from pymarc import Field, Record  # type: ignore[import-untyped]

from app.marc.encoding import decode_record, detect_encoding, normalize_record


@pytest.mark.parametrize(("name", "marker", "encoding"), [("record_utf8.mrc", "a", "utf-8"), ("record_marc8.mrc", " ", "marc-8")])
def test_existing_fixtures(fixtures_dir: Path, name: str, marker: str, encoding: str) -> None:
    data = (fixtures_dir / name).read_bytes()
    detection = detect_encoding(data)
    assert detection.leader_position_9 == marker
    assert detection.encoding == encoding
    record = decode_record(data)
    assert record.leader[9] == "a"
    assert record["245"]["a"] == "Dom Casmurro"


def _binary_record(title: str, control: str) -> bytes:
    record = Record(leader="00000nam  2200000   4500")
    record.add_field(Field(tag="001", data=control), Field(tag="245", indicators=["1", "0"], subfields=["a", title]))
    return record.as_marc()


def test_marc8_combining_marks_in_both_field_types() -> None:
    # Em MARC-8, o acento antecede a letra: E2 = agudo, E4 = til.
    data = _binary_record("Jo\xe4ao e Jos\xe2e", "Caf\xe2e")
    assert detect_encoding(data).encoding == "marc-8"
    record = decode_record(data)
    assert record["245"]["a"] == "João e José"
    assert record["001"].data == "Café"
    utf8 = record.as_marc()
    assert utf8[9:10] == b"a"
    assert decode_record(utf8)["001"].data == "Café"


def test_latin1_is_converted_before_export() -> None:
    data = _binary_record("Capítulos de José", "Edição-01")
    assert detect_encoding(data).encoding == "iso-8859-1"
    record = decode_record(data)
    assert record["245"]["a"] == "Capítulos de José"
    assert record["001"].data == "Edição-01"
    utf8 = record.as_marc()
    assert utf8[9:10] == b"a"
    assert "Capítulos de José".encode() in utf8
    assert decode_record(utf8)["245"].indicators == ["1", "0"]


def test_source_hint_disambiguates_latin1() -> None:
    data = _binary_record("João", "001")
    record = decode_record(data, legacy_encoding="iso-8859-1")
    assert record["245"]["a"] == "João"


def test_normalizing_a_pymarc_record_copies_the_fields() -> None:
    original = Record(leader="00000nam  2200000   4500")
    original.add_field(Field(tag="245", indicators=["0", "0"], subfields=["a", "Coração"]))
    result = normalize_record(original)
    assert original.leader[9] == " "
    assert result.leader[9] == "a"
    assert result["245"]["a"] == "Coração"
    assert result["245"] is not original["245"]


def test_invalid_and_unknown_encoding_records_are_rejected() -> None:
    original = _binary_record("Uma edição", "001")
    with pytest.raises(ValueError, match="ISO 2709 inválido"):
        decode_record(original[:-1])
    unknown = original[:9] + b"?" + original[10:]
    assert detect_encoding(unknown).encoding == "unknown"
    with pytest.raises(ValueError, match="Codificação desconhecida"):
        decode_record(unknown)
    utf8_declared = original[:9] + b"a" + original[10:]
    with pytest.raises(ValueError, match="Texto MARC incompatível"):
        decode_record(utf8_declared)
