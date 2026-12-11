"""Fonte Z39.50 para catálogos da Rede Pergamum."""

from .adapter import Z3950Source
from .yaz_subprocess import YazSubprocess, Z3950Target

# Base pública da Biblioteca Universitária da UFSC no sistema Pergamum.
_UFSC = Z3950Target("z3950.ufsc.br", 210, "Default")


class PergamumSource(Z3950Source):
    def __init__(
        self,
        target: Z3950Target = _UFSC,
        transport: YazSubprocess | None = None,
        *,
        max_records: int = 10,
    ) -> None:
        super().__init__(
            "pergamum", "Rede Pergamum", 85, target, transport, max_records=max_records
        )
