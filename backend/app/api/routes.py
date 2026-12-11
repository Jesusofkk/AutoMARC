"""Rotas autenticadas de catálogo e de exportação em lote."""

from __future__ import annotations

import re
import shutil
from dataclasses import dataclass
from importlib.util import find_spec
from typing import Annotated, Any, cast

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel
from pymarc import Field, PymarcException, Record  # type: ignore[import-untyped]
from starlette.responses import StreamingResponse

from app.marc.export import export_records, record_from_dict
from app.marc.isbn import normalize_isbn
from app.marc.merge import MergeCandidate, MergeResult, merge_candidates
from app.models import (
    BatchExportRequest,
    BatchItemRequest,
    BatchItemResponse,
    CatalogLookupRequest,
    CatalogLookupResponse,
    HealthResponse,
)
from app.sources import BookMetadataQuery, CatalogSources, SourceCandidate
from app.sources.base import isbn_values
from app.storage.db import Database
from app.vision.analyze import (
    VisionAnalyzeResponse,
    analyze_cover_image,
    create_vlm_adapter,
)
from app.vision.preprocess import InvalidImageError
from app.vision.vlm_adapter import (
    VlmConfigurationError,
    VlmConnectionStatus,
    VlmError,
    VlmProviderId,
    delete_vlm_api_key,
    has_vlm_api_key,
    normalize_provider_name,
    store_vlm_api_key,
)

_MAX_VISION_IMAGE_BYTES = 15 * 1024 * 1024

router = APIRouter()
_MEDIA_TYPES = {"mrc": "application/marc", "xml": "application/marcxml+xml", "mrk": "text/plain"}
_INVALID_MARC_TEXT = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


@dataclass(frozen=True, slots=True)
class LocalServices:
    catalog: CatalogSources
    database: Database
    session_id: str


def _services(request: Request) -> LocalServices:
    return cast(LocalServices, request.app.state.services)


def _module_available(name: str) -> bool:
    try:
        return find_spec(name) is not None
    except ModuleNotFoundError:
        return False


@router.get("/health")
async def health() -> HealthResponse:
    return HealthResponse(
        status="ok",
        modules={
            "yaz_client": shutil.which("yaz-client") is not None,
            "onnx": _module_available("rapidocr_onnxruntime"),
            "vlm": _module_available("app.vision.vlm"),
        },
    )


def _isbn_set(record: Record) -> set[str]:
    values = (
        value.split("(", 1)[0].split(":", 1)[0]
        for field in record.get_fields("020")
        for value in field.get_subfields("a")
    )
    return {normalize_isbn(value)[0] for value in isbn_values(values)}


def _cover_url(candidates: list[SourceCandidate], merged: MergeResult, isbn13: str | None) -> str | None:
    title = str(merged.record["245"])
    isbns = {isbn13} if isbn13 else _isbn_set(merged.record)
    winner = next((item.source_id for item in merged.provenance if item.tag == "245"), None)
    fallback = None
    for candidate in candidates:
        if not candidate.cover_url:
            continue
        matches_isbn = bool(isbns & _isbn_set(candidate.record))
        if (
            candidate.source_id == winner
            and str(candidate.record["245"]) == title
            and (not isbns or matches_isbn)
        ):
            return candidate.cover_url
        if fallback is None and matches_isbn:
            fallback = candidate.cover_url
    return fallback


@router.get("/catalog/lookup")
async def catalog_lookup(
    request: Request,
    isbn: str | None = None,
    title: str | None = None,
    author: str | None = None,
    sources: Annotated[list[str] | None, Query()] = None,
    bracketed_sources: Annotated[list[str] | None, Query(alias="sources[]")] = None,
) -> CatalogLookupResponse:
    query = CatalogLookupRequest(
        isbn=isbn, title=title, author=author, sources=[*(sources or []), *(bracketed_sources or [])],
    )
    catalog = _services(request).catalog
    selected = set(query.sources)
    if selected.difference(catalog.sources):
        raise HTTPException(status_code=422, detail="A consulta contém fontes desconhecidas.")

    isbn13 = None
    if query.isbn is not None:
        try:
            isbn13, isbn10 = normalize_isbn(query.isbn)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="Informe um ISBN válido.") from exc
        candidates = await catalog.search_by_isbn(isbn13, isbn10, source_ids=selected or None)
    else:
        query_title, query_author = (query.title or "").strip(), (query.author or "").strip()
        if not query_title or not query_author:
            raise HTTPException(status_code=422, detail="Informe um ISBN ou o título e o autor.")
        candidates = await catalog.search_by_metadata(
            BookMetadataQuery(query_title, query_author), source_ids=selected or None,
        )

    try:
        merged = merge_candidates(
            (
                MergeCandidate(
                    candidate.source_id,
                    catalog.sources[candidate.source_id].authority_rank,
                    catalog.sources[candidate.source_id].protocol,
                    candidate.record,
                )
                for candidate in candidates
            ),
            isbn=isbn13,
        )
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Nenhum registro encontrado para a consulta.") from exc

    return CatalogLookupResponse(
        merged_record_mrk=export_records([merged.record], "mrk").decode("utf-8"),
        marc_fields_with_provenance=merged.provenance,
        raw_candidates=[
            {
                "source_id": candidate.source_id,
                "record_json": candidate.record.as_dict(),
                "cover_url": candidate.cover_url,
            }
            for candidate in candidates
        ],
        cover_url=_cover_url(candidates, merged, isbn13),
    )


async def _session(services: LocalServices, session_id: str | None) -> str:
    if session_id is None:
        return services.session_id
    if await services.database.get_session(session_id) is None:
        raise HTTPException(status_code=404, detail="Sessão de lote não encontrada.")
    return session_id


def _record_from_json(payload: dict[str, Any]) -> Record:
    try:
        record = record_from_dict(payload)
        if (
            not str(record.leader).isprintable()
            or not record.fields
            or any(not _valid_field(field) for field in record.fields)
        ):
            raise ValueError
        export_records([record], "mrc")
    except (IndexError, PymarcException, StopIteration, ValueError) as exc:
        raise HTTPException(status_code=422, detail="Representação MARC JSON inválida.") from exc
    return record


def _valid_field(field: Field) -> bool:
    if len(field.tag) != 3 or not field.tag.isascii() or not field.tag.isdigit():
        return False
    if field.is_control_field():
        return _valid_field_text(field.data)
    return (
        all(
            isinstance(indicator, str) and len(indicator) == 1
            and indicator.isascii() and indicator.isprintable()
            for indicator in field.indicators
        )
        and bool(field.subfields)
        and all(_valid_field_text(value) for value in field.subfields)
        and all(len(code) == 1 and code.isascii() for code in field.subfields[::2])
    )


def _valid_field_text(value: object) -> bool:
    return isinstance(value, str) and _INVALID_MARC_TEXT.search(value) is None


@router.post("/batch/items", status_code=201)
async def add_batch_item(
    request: Request, payload: BatchItemRequest, session_id: str | None = None,
) -> BatchItemResponse:
    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Informe o título do registro.")
    record = _record_from_json(payload.record_json)
    services = _services(request)
    session = await _session(services, session_id)
    item, count = await services.database.add_batch_item(
        session,
        isbn=payload.isbn.strip() or None,
        title=title,
        marc_json=record.as_dict(),
        provenance_json={"source_summary": payload.source_summary},
    )
    return BatchItemResponse(item_id=item.id, batch_count=count)


@router.get("/batch/items")
async def list_batch_items(request: Request, session_id: str | None = None) -> list[dict[str, Any]]:
    services = _services(request)
    session = await _session(services, session_id)
    items = await services.database.list_batch_items(session)
    return [
        {
            "id": item.id,
            "session_id": item.session_id,
            "isbn": item.isbn,
            "title": item.title,
            "source_summary": item.provenance_json.get("source_summary", ""),
            "created_at": item.created_at,
        }
        for item in items
    ]


@router.delete("/batch/items/{item_id}")
async def delete_batch_item(request: Request, item_id: str) -> dict[str, bool]:
    if not await _services(request).database.delete_batch_item(item_id):
        raise HTTPException(status_code=404, detail="Item do lote não encontrado.")
    return {"ok": True}


@router.post("/batch/export")
async def export_batch(request: Request, payload: BatchExportRequest) -> StreamingResponse:
    if not payload.item_ids or len(set(payload.item_ids)) != len(payload.item_ids):
        raise HTTPException(status_code=422, detail="Selecione itens do lote sem duplicatas.")
    items = await _services(request).database.get_batch_items(payload.item_ids)
    if len(items) != len(payload.item_ids):
        raise HTTPException(status_code=404, detail="Um ou mais itens do lote não foram encontrados.")
    try:
        content = export_records((record_from_dict(item.marc_json) for item in items), payload.format)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return StreamingResponse(
        iter([content]),
        media_type=_MEDIA_TYPES[payload.format],
        headers={"Content-Disposition": f'attachment; filename="registros.{payload.format}"'},
    )


class _VlmKeySaveRequest(BaseModel):
    provider: VlmProviderId
    api_key: str


class _VlmProviderStatusResponse(BaseModel):
    provider: VlmProviderId
    configured: bool
    requires_key: bool


class _VlmConnectionTestRequest(BaseModel):
    provider: VlmProviderId
    model: str | None = None
    base_url: str | None = None


@router.post("/vision/analyze", response_model=VisionAnalyzeResponse)
async def vision_analyze(
    image: Annotated[UploadFile | None, File()] = None,
    file: Annotated[UploadFile | None, File()] = None,
    use_vlm: Annotated[bool, Form()] = False,
    vlm_provider: Annotated[str | None, Form()] = None,
    vlm_model: Annotated[str | None, Form()] = None,
    vlm_base_url: Annotated[str | None, Form()] = None,
) -> VisionAnalyzeResponse:
    """Executa a cascata de visão computacional (barcode -> RapidOCR -> VLM opcional)."""
    upload = image or file
    if upload is None:
        raise HTTPException(
            status_code=422,
            detail="Envie uma imagem no campo multipart 'image' para análise.",
        )

    image_bytes = await upload.read(_MAX_VISION_IMAGE_BYTES + 1)
    await upload.close()
    if not image_bytes:
        raise HTTPException(status_code=422, detail="A imagem enviada está vazia.")
    if len(image_bytes) > _MAX_VISION_IMAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail="A imagem excede o limite máximo de 15 MB.",
        )

    try:
        return await analyze_cover_image(
            image_bytes,
            use_vlm=use_vlm,
            vlm_provider=vlm_provider,
            vlm_model=vlm_model,
            vlm_base_url=vlm_base_url,
        )
    except InvalidImageError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/vision/vlm/status", response_model=_VlmProviderStatusResponse)
async def vision_vlm_status(provider: VlmProviderId) -> _VlmProviderStatusResponse:
    """Consulta se o provedor VLM possui credencial salva no cofre do SO (sem expor a chave)."""
    canonical = normalize_provider_name(provider)
    return _VlmProviderStatusResponse(
        provider=canonical,
        configured=has_vlm_api_key(canonical),
        requires_key=canonical != "ollama",
    )


@router.post("/vision/vlm/config", response_model=_VlmProviderStatusResponse)
async def vision_vlm_save_key(payload: _VlmKeySaveRequest) -> _VlmProviderStatusResponse:
    """Armazena a chave VLM exclusivamente no cofre de credenciais do SO (keyring)."""
    try:
        store_vlm_api_key(payload.provider, payload.api_key)
    except VlmConfigurationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _VlmProviderStatusResponse(
        provider=payload.provider,
        configured=has_vlm_api_key(payload.provider),
        requires_key=payload.provider != "ollama",
    )


@router.delete("/vision/vlm/config", response_model=_VlmProviderStatusResponse)
async def vision_vlm_delete_key(provider: VlmProviderId) -> _VlmProviderStatusResponse:
    """Remove a chave VLM armazenada no cofre de credenciais do SO."""
    try:
        delete_vlm_api_key(provider)
    except VlmConfigurationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _VlmProviderStatusResponse(
        provider=provider,
        configured=has_vlm_api_key(provider),
        requires_key=provider != "ollama",
    )


@router.post("/vision/vlm/test", response_model=VlmConnectionStatus)
async def vision_vlm_test_connection(
    payload: _VlmConnectionTestRequest,
) -> VlmConnectionStatus:
    """Testa conectividade do provedor VLM usando a credencial salva no cofre do SO."""
    try:
        adapter = create_vlm_adapter(
            provider=payload.provider,
            model=payload.model,
            base_url=payload.base_url,
        )
        return await adapter.test_connection()
    except VlmError as exc:
        return VlmConnectionStatus(
            ok=False,
            provider=payload.provider,
            model=payload.model or "",
            message=str(exc),
        )
