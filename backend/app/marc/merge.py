"""Mesclagem bibliográfica por manifestação e autoridade da fonte."""

import re
import unicodedata
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from difflib import SequenceMatcher
from typing import Literal

from pymarc import Field, Record  # type: ignore[import-untyped]

from app.models import MarcFieldProvenance

from .encoding import normalize_record
from .isbn import normalize_isbn, validate_isbn

_COMPLETENESS_GROUPS = (
    ("100", "110"), ("245",), ("260", "264"), ("300",), ("082", "080"), ("650",),
)
_ENRICHMENT_TAGS = ("050", "080", "082", "500", "504", "520", "650")


@dataclass(frozen=True, slots=True)
class MergeCandidate:
    source_id: str
    authority_rank: int
    protocol: Literal["z3950", "sru", "rest"]
    record: Record


@dataclass(frozen=True, slots=True)
class MergeResult:
    record: Record
    provenance: list[MarcFieldProvenance]


def _text_key(value: str) -> str:
    text = unicodedata.normalize("NFKD", value.casefold())
    text = "".join(char for char in text if not unicodedata.combining(char))
    return " ".join(re.findall(r"[^\W_]+", text))


def _publication_year(record: Record) -> str:
    field = record["008"]
    if field is not None and re.fullmatch(r"[1-9][0-9]{3}", field.data[7:11]):
        return str(field.data[7:11])
    fields = record.get_fields("260") + [
        field for field in record.get_fields("264") if field.indicator2 == "1"
    ]
    for field in fields:
        for value in field.get_subfields("c"):
            year = re.search(r"(?<![0-9])[1-9][0-9]{3}(?![0-9])", value)
            if year:
                return year.group()
    return ""


def _title_and_author(record: Record) -> tuple[str, str]:
    title = record["245"]
    author = next(iter(record.get_fields("100", "110", "111")), None)
    title_key = _text_key(" ".join(title.get_subfields("a", "b"))) if title is not None else ""
    author_key = " ".join(sorted(_text_key(author["a"] or "").split())) if author is not None else ""
    return title_key, author_key


def _metadata_matches(first: Record, second: Record) -> bool:
    year = _publication_year(first)
    if not year or year != _publication_year(second):
        return False
    return all(
        bool(left and right) and SequenceMatcher(None, left, right, autojunk=False).ratio() >= 0.9
        for left, right in zip(_title_and_author(first), _title_and_author(second), strict=True)
    )


def _isbn_value(value: str) -> str:
    return "".join(re.split(r"[(:]", value, maxsplit=1)[0].split()).replace("-", "").upper()


def _isbns(record: Record) -> set[str]:
    return {
        normalize_isbn(value)[0]
        for field in record.get_fields("020")
        for subfield in field.get_subfields("a")
        if validate_isbn(value := _isbn_value(subfield))
    }


def _match(winner: Record, candidate: Record, wanted: str | None) -> bool:
    candidate_isbns = _isbns(candidate)
    if wanted and candidate_isbns:
        return wanted in candidate_isbns
    winner_isbns = _isbns(winner)
    if winner_isbns and candidate_isbns:
        return bool(winner_isbns & candidate_isbns)
    return _metadata_matches(winner, candidate)


def _rank(candidate: MergeCandidate) -> tuple[int, int, str]:
    completeness = sum(bool(candidate.record.get_fields(*tags)) for tags in _COMPLETENESS_GROUPS)
    native_bonus = 3 if candidate.protocol in {"z3950", "sru"} else 0
    score = candidate.authority_rank + native_bonus + completeness
    return -score, -candidate.authority_rank, candidate.source_id


def _isbn_field_key(field: Field) -> frozenset[tuple[str, str]]:
    qualifiers = " ".join(field.get_subfields("q"))
    keys = set()
    for item in field.get_subfields("a"):
        isbn = _isbn_value(item)
        if validate_isbn(isbn):
            annotation = re.split(r"[(:]", item, maxsplit=1)[1:]
            keys.add((isbn, _text_key(" ".join([qualifiers, *annotation]))))
    return frozenset(keys)


def _subject_priority(candidate: MergeCandidate) -> int:
    # 040$b informa o idioma da catalogação. Indicadores 0–3 identificam
    # vocabulários externos e não recebem a preferência pelo idioma local.
    cataloguing = candidate.record["040"]
    local_vocabulary = any(field.indicator2 in {"4", "7"} for field in candidate.record.get_fields("650"))
    return int(bool(cataloguing is not None and cataloguing["b"] == "por" and local_vocabulary))


def merge_candidates(candidates: Iterable[MergeCandidate], *, isbn: str | None = None) -> MergeResult:
    """Seleciona a base do registro e completa lacunas de fontes da mesma manifestação."""
    ranked = sorted(
        (
            MergeCandidate(item.source_id, item.authority_rank, item.protocol, normalize_record(item.record))
            for item in candidates
        ),
        key=_rank,
    )
    wanted = normalize_isbn(isbn)[0] if isbn is not None else None
    winner = next((item for item in ranked if wanted is None or wanted in _isbns(item.record)), None)
    if winner is None:
        raise ValueError("Nenhum registro candidato corresponde à manifestação consultada.")
    others = [item for item in ranked if item is not winner and _match(winner.record, item.record, wanted)]

    # Somente classificação, assuntos, notas e ISBNs podem vir de outra base.
    # Os campos descritivos mantêm a política de catalogação do vencedor.
    merged = normalize_record(winner.record)
    origins = [winner.source_id for field in merged.fields]
    fixed_data = merged["008"]
    work_is_portuguese = fixed_data is not None and fixed_data.data[35:38] == "por"
    for tag in _ENRICHMENT_TAGS:
        if tag in merged:
            continue
        sources = sorted(others, key=_subject_priority, reverse=True) if tag == "650" and work_is_portuguese else others
        for source in sources:
            fields = source.record.get_fields(tag)
            if fields:
                merged.add_field(*fields)
                origins.extend(source.source_id for field in fields)
                break

    isbn_keys = set().union(*(_isbn_field_key(field) for field in merged.get_fields("020")))
    for source in others:
        for field in source.record.get_fields("020"):
            keys = _isbn_field_key(field)
            if keys - isbn_keys:
                merged.add_field(field)
                origins.append(source.source_id)
                isbn_keys.update(keys)

    selected: dict[str, set[str]] = defaultdict(set)
    alternatives: dict[str, dict[str, None]] = defaultdict(dict)
    for field in merged.fields:
        selected[field.tag].add(str(field))
    for candidate in (winner, *others):
        for field in candidate.record.fields:
            value = str(field)
            if value not in selected[field.tag]:
                alternatives[field.tag].setdefault(value, None)
    return MergeResult(
        record=merged,
        provenance=[
            MarcFieldProvenance(
                tag=field.tag,
                source_id=source_id,
                is_merged=source_id != winner.source_id,
                alternatives=list(alternatives[field.tag]),
            )
            for field, source_id in zip(merged.fields, origins, strict=True)
        ],
    )
