import pytest
from pymarc import Field, Record  # type: ignore[import-untyped]

from app.marc.merge import MergeCandidate, merge_candidates


def _data(tag: str, value: str, first: str = " ", second: str = " ") -> Field:
    return Field(tag=tag, indicators=[first, second], subfields=["a", value])


def _record(
    title: str,
    author: str = "Assis, Machado de",
    year: str = "2023",
    isbn: str | None = None,
) -> Record:
    record = Record(leader="00000nam  2200000   4500")
    record.add_field(
        Field(tag="008", data=f"230101s{year}                        por  "),
        _data("100", author),
        _data("245", title, "1", "0"),
    )
    if isbn:
        record.add_field(_data("020", isbn))
    return record


def test_same_isbn_keeps_winner_description_and_adds_safe_fields() -> None:
    primary = _record("Dom Casmurro", isbn="978-0-8044-2957-3")
    primary.add_field(Field(tag="001", data="BN-321"), _data("260", "Rio de Janeiro"))
    primary.add_field(_data("082", "869.93"))
    secondary = _record("Dom Casmurro : romance", isbn="0-8044-2957-x")
    secondary.add_field(Field(tag="001", data="LOC-91"))
    secondary.add_field(_data("264", "São Paulo"), _data("336", "texto"), _data("300", "233 p."))
    secondary.add_field(_data("082", "869.8992"), _data("520", "Romance de Machado de Assis."))
    secondary.add_field(_data("020", "9780804429573"))

    result = merge_candidates([
        MergeCandidate("loc_sru", 8, "sru", secondary),
        MergeCandidate("bn_br", 20, "z3950", primary),
    ])
    assert result.record.leader[9] == "a"
    assert result.record["001"].data == "BN-321"
    assert result.record["245"]["a"] == "Dom Casmurro"
    assert result.record["082"]["a"] == "869.93"
    assert not result.record.get_fields("264", "336", "300")
    assert [field["a"] for field in result.record.get_fields("020")] == ["978-0-8044-2957-3", "0-8044-2957-x"]
    assert [field.tag for field in result.record.fields] == [item.tag for item in result.provenance]
    provenance = {item.tag: item for item in result.provenance}
    assert provenance["245"].source_id == "bn_br"
    assert not provenance["245"].is_merged
    assert provenance["245"].alternatives == [str(secondary["245"])]
    assert provenance["520"].source_id == "loc_sru"
    assert provenance["520"].is_merged
    assert "520" not in primary


def test_query_isbn_excludes_other_editions_despite_identical_metadata() -> None:
    match = _record("Dom Casmurro", isbn="080442957X")
    other_edition = _record("Dom Casmurro", isbn="9780306406157")
    other_edition.add_field(_data("520", "Resumo de outra edição."))
    candidates = [
        MergeCandidate("loc_sru", 50, "sru", other_edition),
        MergeCandidate("bn_br", 20, "z3950", match),
    ]
    result = merge_candidates(candidates, isbn="9780804429573")
    assert result.record["020"]["a"] == "080442957X"
    assert result.record["520"] is None
    with pytest.raises(ValueError, match="Nenhum registro candidato"):
        merge_candidates(candidates, isbn="9791090636071")


def test_text_match_requires_author_and_year() -> None:
    primary = _record("Memórias póstumas de Brás Cubas")
    matching = _record("Memorias postumas de Bras Cubas /", "Machado de Assis")
    matching.add_field(_data("520", "O narrador relata a própria vida."))
    wrong_year = _record("Memórias póstumas de Brás Cubas", year="1990")
    wrong_year.add_field(_data("500", "Nota de outra edição."))
    wrong_author = _record("Memórias póstumas de Brás Cubas", author="Outro autor")
    wrong_author.add_field(_data("504", "Bibliografia de outra obra."))
    result = merge_candidates([
        MergeCandidate("loc_sru", 20, "sru", primary),
        MergeCandidate("google_books", 9, "rest", matching),
        MergeCandidate("usp", 11, "z3950", wrong_year),
        MergeCandidate("openlibrary", 8, "rest", wrong_author),
    ])
    assert result.record["520"]["a"] == "O narrador relata a própria vida."
    assert not result.record.get_fields("500", "504")


def test_portuguese_subject_vocabularies_take_precedence_for_portuguese_works() -> None:
    primary = _record("História do Brasil", isbn="9780804429573")
    english = _record("História do Brasil", isbn="9780804429573")
    english.add_field(_data("650", "Brazil — History", " ", "0"))
    portuguese = _record("História do Brasil", isbn="9780804429573")
    portuguese.add_field(Field(tag="040", indicators=[" ", " "], subfields=["b", "por"]))
    portuguese.add_field(_data("650", "Brasil — História", " ", "4"))
    assert primary["008"].data[35:38] == "por"
    result = merge_candidates([
        MergeCandidate("bn_br", 20, "z3950", primary),
        MergeCandidate("loc_sru", 15, "sru", english),
        MergeCandidate("usp", 10, "z3950", portuguese),
    ])
    assert result.record["650"]["a"] == "Brasil — História"
    provenance = next(item for item in result.provenance if item.tag == "650")
    assert provenance.source_id == "usp" and provenance.is_merged
    assert provenance.alternatives == [str(english["650"])]


def test_native_records_and_structural_completeness_affect_ranking() -> None:
    native = _record("Dom Casmurro", isbn="9780804429573")
    native.add_field(_data("300", "233 p."), _data("264", "Rio de Janeiro"))
    rest = _record("Dom Casmurro", isbn="9780804429573")
    result = merge_candidates([
        MergeCandidate("google_books", 12, "rest", rest),
        MergeCandidate("loc_sru", 10, "sru", native),
    ])
    assert result.record["300"]["a"] == "233 p."
    assert next(item for item in result.provenance if item.tag == "300").source_id == "loc_sru"


def test_empty_candidates_are_rejected() -> None:
    with pytest.raises(ValueError, match="Nenhum registro candidato"):
        merge_candidates([])
