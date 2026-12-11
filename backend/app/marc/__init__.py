"""Núcleo bibliográfico para leitura, mesclagem e exportação MARC 21."""

from .encoding import decode_record, detect_encoding, normalize_record
from .export import export_records, record_from_dict
from .isbn import (
    isbn10_to_isbn13,
    isbn13_to_isbn10,
    normalize_isbn,
    validate_isbn,
    validate_isbn10,
    validate_isbn13,
)
from .merge import MergeCandidate, MergeResult, merge_candidates

__all__ = [
    "MergeCandidate",
    "MergeResult",
    "decode_record",
    "detect_encoding",
    "export_records",
    "isbn10_to_isbn13",
    "isbn13_to_isbn10",
    "merge_candidates",
    "normalize_isbn",
    "normalize_record",
    "record_from_dict",
    "validate_isbn",
    "validate_isbn10",
    "validate_isbn13",
]
