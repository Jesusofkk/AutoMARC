"""Modelos Pydantic de contrato da API local do sidecar (Arquitetura Secao 6).

Estes modelos espelham os tipos TS de packages/rtc-barcode/src/types.ts e
definem o contrato de entrada/saida dos endpoints /health, /catalog/lookup,
/batch/items e /batch/export. Sem lógica de negocio: apenas validacao de dados.
"""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field


class HealthResponse(BaseModel):
    status: str
    version: str = "0.1.0"
    modules: dict[str, bool]


class EncodingDetection(BaseModel):
    """Resultado da inspecao de Leader[9] (Secao 8: MARC-8/ISO-8859-1 -> UTF-8)."""

    leader_position_9: str
    encoding: Literal["utf-8", "marc-8", "iso-8859-1", "unknown"]


class CatalogLookupRequest(BaseModel):
    isbn: Optional[str] = None
    title: Optional[str] = None
    author: Optional[str] = None
    sources: list[str] = Field(default_factory=list)


class MarcFieldProvenance(BaseModel):
    tag: str
    source_id: str
    is_merged: bool = False
    alternatives: list[str] = Field(default_factory=list)


class CatalogLookupResponse(BaseModel):
    merged_record_mrk: str
    marc_fields_with_provenance: list[MarcFieldProvenance] = Field(default_factory=list)
    raw_candidates: list[dict] = Field(default_factory=list)
    cover_url: Optional[str] = None


class BatchItemRequest(BaseModel):
    record_json: dict
    isbn: str
    title: str
    source_summary: str


class BatchItemResponse(BaseModel):
    item_id: str
    batch_count: int


class BatchExportRequest(BaseModel):
    item_ids: list[str]
    format: Literal["mrc", "xml", "mrk"]
