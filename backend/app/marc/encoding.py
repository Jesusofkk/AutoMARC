"""Leitura de ISO 2709 e normalização dos campos MARC para Unicode."""

from copy import deepcopy
from itertools import chain
from typing import Literal, cast

from pymarc import Field, PymarcException, RawField, Record, marc8_to_unicode  # type: ignore[import-untyped]
from pymarc.marc8_mapping import CODESETS, ODD_MAP  # type: ignore[import-untyped]

from app.models import EncodingDetection

type LegacyEncoding = Literal["marc-8", "iso-8859-1"]
type Encoding = Literal["utf-8", "marc-8", "iso-8859-1", "unknown"]

_ANSEL = CODESETS[0x45]


def _raw_record(data: bytes) -> Record:
    try:
        base_address = int(data[12:17])
        if (
            int(data[:5]) != len(data)
            or not 24 < base_address < len(data)
            or (base_address - 25) % 12 != 0
            or data[base_address - 1] != 0x1E
            or data[-1] != 0x1D
        ):
            raise ValueError
        for start in range(24, base_address - 1, 12):
            length = int(data[start + 3 : start + 7])
            offset = int(data[start + 7 : start + 12])
            end = base_address + offset + length - 1
            if length <= 0 or offset < 0 or end >= len(data) - 1 or data[end] != 0x1E:
                raise ValueError
        record = Record()
        record.decode_marc(data, to_unicode=False)
    except (ValueError, PymarcException) as exc:
        raise ValueError("Registro ISO 2709 inválido.") from exc
    return record


def _raw_values(field: Field) -> list[bytes]:
    if field.is_control_field():
        return [cast(bytes, field.data)]
    return cast(list[bytes], field.subfields[1::2])


def _looks_like_latin1(value: bytes) -> bool:
    marks = 0
    for byte in value:
        mapping = _ANSEL.get(byte)
        if byte >= 0xA0 and mapping is None and byte not in ODD_MAP:
            return True
        if mapping and mapping[1]:
            marks += 1
            continue
        if marks and not chr(byte).isalpha():
            return True
        marks = 0
    return marks > 0


def _detect(record: Record) -> EncodingDetection:
    marker = str(record.leader)[9]
    encoding: Encoding
    if marker == "a":
        encoding = "utf-8"
    elif marker == " ":
        texts = list(chain.from_iterable(_raw_values(field) for field in record.fields))
        # Designações de conjunto por ESC identificam MARC-8 mesmo sem ANSEL.
        encoding = "marc-8"
        if not any(b"\x1b" in text for text in texts) and any(
            _looks_like_latin1(text) for text in texts
        ):
            encoding = "iso-8859-1"
    else:
        encoding = "unknown"
    return EncodingDetection(leader_position_9=marker, encoding=encoding)


def detect_encoding(data: bytes) -> EncodingDetection:
    """Inspeciona o Leader[9] e diferencia as codificações legadas por heurística."""
    return _detect(_raw_record(data))


def _decode(value: bytes, encoding: Encoding) -> str:
    if encoding == "marc-8":
        return marc8_to_unicode(value, hide_utf8_warnings=True)
    return value.decode(encoding)


def decode_record(data: bytes, *, legacy_encoding: LegacyEncoding | None = None) -> Record:
    """Lê um registro ISO 2709, aceitando a codificação informada pela fonte."""
    # O pymarc decodifica os campos de controle por um caminho diferente dos
    # subcampos. A leitura dos bytes preserva ambos para a mesma conversão.
    raw = _raw_record(data)
    if legacy_encoding is not None and str(raw.leader)[9] == " ":
        encoding: Encoding = legacy_encoding
    else:
        encoding = _detect(raw).encoding
    if encoding == "unknown":
        raise ValueError("Codificação desconhecida no Leader[9].")

    record = Record(force_utf8=True)
    leader = str(raw.leader)
    record.leader = leader[:9] + "a" + leader[10:]
    try:
        for field in raw.fields:
            values = [_decode(value, encoding) for value in _raw_values(field)]
            if field.is_control_field():
                record.add_field(Field(tag=field.tag, data=values[0]))
            else:
                subfields = list(chain.from_iterable(zip(field.subfields[::2], values, strict=True)))
                record.add_field(Field(tag=field.tag, indicators=field.indicators, subfields=subfields))
    except UnicodeError as exc:
        raise ValueError("Texto MARC incompatível com a codificação do registro.") from exc
    return record


def normalize_record(record: Record) -> Record:
    """Copia um registro pymarc e marca sua representação Unicode como UTF-8."""
    if any(isinstance(field, RawField) for field in record.fields):
        return decode_record(record.as_marc())
    leader = str(record.leader)
    if len(leader) != 24 or not leader.isascii():
        raise ValueError("Leader MARC inválido.")
    normalized = deepcopy(record)
    normalized.leader = leader[:9] + "a" + leader[10:]
    return normalized
