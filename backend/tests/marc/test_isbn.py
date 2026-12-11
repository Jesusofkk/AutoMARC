import pytest

from app.marc.isbn import (
    isbn10_to_isbn13,
    isbn13_to_isbn10,
    normalize_isbn,
    validate_isbn,
    validate_isbn10,
    validate_isbn13,
)


@pytest.mark.parametrize("formatted", ["0-8044-2957-x", " 080442957X ", "0 8044 2957 X"])
def test_isbn10_roundtrip(formatted: str) -> None:
    assert validate_isbn10(formatted)
    assert isbn10_to_isbn13(formatted) == "9780804429573"
    assert isbn13_to_isbn10("978-0-8044-2957-3") == "080442957X"
    assert normalize_isbn(formatted) == ("9780804429573", "080442957X")


def test_isbn13_prefix_979_has_no_isbn10_equivalent() -> None:
    assert validate_isbn13("979-10-90636-07-1")
    assert normalize_isbn("979-10-90636-07-1") == ("9791090636071", None)
    assert isbn13_to_isbn10("9791090636071") is None


@pytest.mark.parametrize("value", ["", "0804429570", "9780804429574", "4006381333931", "０80442957X", "0X0442957X"])
def test_invalid_isbn(value: str) -> None:
    assert not validate_isbn(value)
    with pytest.raises(ValueError, match="ISBN inválido"):
        normalize_isbn(value)


def test_conversion_rejects_the_wrong_length() -> None:
    with pytest.raises(ValueError, match="ISBN-10 inválido"):
        isbn10_to_isbn13("9780804429573")
    with pytest.raises(ValueError, match="ISBN-13 inválido"):
        isbn13_to_isbn10("080442957X")
