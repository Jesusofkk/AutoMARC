"""Fonte Z39.50 da Fundação Biblioteca Nacional."""

from .adapter import Z3950Source
from .yaz_subprocess import YazSubprocess, Z3950Target


class BibliotecaNacionalSource(Z3950Source):
    def __init__(
        self,
        target: Z3950Target,
        transport: YazSubprocess | None = None,
        *,
        max_records: int = 10,
    ) -> None:
        super().__init__(
            "bn_br", "Fundação Biblioteca Nacional", 100, target, transport, max_records=max_records
        )
