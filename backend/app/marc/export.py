"""Exportação unitária e em lote de registros MARC 21."""

import json
from collections.abc import Iterable
from io import BytesIO, StringIO
from typing import Literal

from pymarc import JSONReader, MARCWriter, Record, TextWriter, XMLWriter  # type: ignore[import-untyped]

from .encoding import decode_record, normalize_record

type ExportFormat = Literal["mrc", "xml", "mrk"]


def record_from_dict(data: dict) -> Record:
    """Restaura o formato gerado por ``pymarc.Record.as_dict()``."""
    try:
        if not isinstance(data["leader"], str) or not isinstance(data["fields"], list):
            raise TypeError
        if any(not isinstance(field, dict) or len(field) != 1 for field in data["fields"]):
            raise ValueError
        reader = JSONReader(StringIO(json.dumps(data, ensure_ascii=False, allow_nan=False)))
        record = normalize_record(next(iter(reader)))
        _validate_fields(record)
    except (AttributeError, IndexError, KeyError, StopIteration, TypeError, ValueError) as exc:
        raise ValueError("Representação JSON de registro MARC inválida.") from exc
    return record


def _validate_fields(record: Record) -> None:
    if not record.fields:
        raise ValueError("Registro MARC sem campos.")
    for field in record.fields:
        if len(field.tag) != 3 or not field.tag.isascii():
            raise ValueError("Etiqueta de campo MARC inválida.")
        if field.is_control_field():
            if not isinstance(field.data, str):
                raise ValueError("Valor de campo de controle MARC inválido.")
        elif (
            len(field.indicators) != 2
            or not all(isinstance(value, str) and len(value) == 1 and value.isascii() for value in field.indicators)
            or len(field.subfields) % 2 != 0
            or not all(isinstance(value, str) for value in field.subfields)
            or not all(len(code) == 1 and code.isascii() for code in field.subfields[::2])
        ):
            raise ValueError("Indicadores ou subcampos MARC inválidos.")


def _normalize_for_export(record: Record | bytes) -> Record:
    normalized = decode_record(record) if isinstance(record, bytes) else normalize_record(record)
    _validate_fields(normalized)
    return normalized


def export_records(records: Iterable[Record | bytes], format: ExportFormat) -> bytes:
    """Serializa os registros em ISO 2709, MARCXML ou texto MarcEdit em UTF-8."""
    if format == "mrk":
        text = StringIO(newline="\r\n")
        writer = TextWriter(text)
        for record in records:
            writer.write(_normalize_for_export(record))
        return text.getvalue().encode("utf-8")

    output = BytesIO()
    if format == "mrc":
        writer = MARCWriter(output)
    elif format == "xml":
        writer = XMLWriter(output)
    else:
        raise ValueError("Formato de exportação MARC inválido.")
    for record in records:
        normalized = _normalize_for_export(record)
        if format == "mrc":
            field_lengths = [len(field.as_marc("utf-8")) for field in normalized.fields]
            record_length = sum(field_lengths) + 12 * len(field_lengths) + 26
            if any(length > 9999 for length in field_lengths) or record_length > 99999:
                raise ValueError("Registro excede os limites do formato ISO 2709.")
        writer.write(normalized)
    writer.close(close_fh=False)
    return output.getvalue()
