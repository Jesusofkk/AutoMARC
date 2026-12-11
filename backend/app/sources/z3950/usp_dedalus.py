"""Fonte Z39.50 do catálogo Dedalus da Universidade de São Paulo."""

from .adapter import Z3950Source
from .yaz_subprocess import YazSubprocess, Z3950Target


class USPDedalusSource(Z3950Source):
    def __init__(
        self,
        target: Z3950Target,
        transport: YazSubprocess | None = None,
        *,
        max_records: int = 10,
    ) -> None:
        super().__init__(
            "usp_dedalus", "USP / Dedalus", 95, target, transport, max_records=max_records
        )
