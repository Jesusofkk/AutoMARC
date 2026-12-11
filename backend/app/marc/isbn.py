"""Validação e conversão de ISBN-10 e ISBN-13."""

import re


def _compact(value: str) -> str:
    return re.sub(r"[\s-]", "", value).upper()


def _check_digit_10(base: str) -> str:
    digit = -sum(weight * int(char) for weight, char in zip(range(10, 1, -1), base)) % 11
    return "X" if digit == 10 else str(digit)


def _check_digit_13(base: str) -> str:
    total = sum(int(char) * (1 if index % 2 == 0 else 3) for index, char in enumerate(base))
    return str(-total % 10)


def validate_isbn10(value: str) -> bool:
    """Verifica o formato e o dígito de controle módulo 11."""
    value = _compact(value)
    return bool(re.fullmatch(r"[0-9]{9}[0-9X]", value)) and value[-1] == _check_digit_10(value[:9])


def validate_isbn13(value: str) -> bool:
    """Verifica o prefixo bibliográfico e o dígito de controle módulo 10."""
    value = _compact(value)
    return bool(re.fullmatch(r"97[89][0-9]{10}", value)) and value[-1] == _check_digit_13(value[:12])


def validate_isbn(value: str) -> bool:
    return validate_isbn10(value) or validate_isbn13(value)


def isbn10_to_isbn13(value: str) -> str:
    value = _compact(value)
    if not validate_isbn10(value):
        raise ValueError("ISBN-10 inválido.")
    base = "978" + value[:9]
    return base + _check_digit_13(base)


def isbn13_to_isbn10(value: str) -> str | None:
    value = _compact(value)
    if not validate_isbn13(value):
        raise ValueError("ISBN-13 inválido.")
    if value.startswith("979"):
        return None
    base = value[3:12]
    return base + _check_digit_10(base)


def normalize_isbn(value: str) -> tuple[str, str | None]:
    """Devolve o ISBN-13 e, quando disponível, o ISBN-10 equivalentes."""
    value = _compact(value)
    if validate_isbn10(value):
        return isbn10_to_isbn13(value), value
    if validate_isbn13(value):
        return value, isbn13_to_isbn10(value)
    raise ValueError("ISBN inválido.")
