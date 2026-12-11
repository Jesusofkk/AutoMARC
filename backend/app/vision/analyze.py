"""Orquestrador da cascata de visão computacional (Camadas 1, 2 e 3).

Fluxo em cascata conforme ARCHITECTURE.md Seção 4 e 6.1:
1. Camada 1 — Código de barras local via ``zxing-cpp`` (fallback server-side).
2. Pré-processamento — Detecção de nitidez (variância do Laplaciano) + CLAHE.
3. Camada 2 — OCR local em CPU via ``rapidocr-onnxruntime`` + heurística pós-OCR.
4. Camada 3 — VLM opcional (Gemini / OpenAI-compatible / Ollama) apenas sob demanda.
"""

from __future__ import annotations

import os
from collections.abc import Callable, Sequence
from io import BytesIO
from typing import Literal

import httpx
from pydantic import BaseModel, Field

from app.marc.isbn import normalize_isbn
from app.vision.gemini_adapter import GeminiVlmAdapter
from app.vision.ocr import OcrQuery, RapidOcrEngine
from app.vision.ollama_adapter import OllamaVlmAdapter
from app.vision.openai_adapter import OpenAiVlmAdapter
from app.vision.preprocess import (
    PreprocessConfig,
    detect_mime_type,
    preprocess_image,
)
from app.vision.vlm_adapter import (
    VlmAdapter,
    VlmConfigurationError,
    VlmError,
    VlmMetadata,
    has_vlm_api_key,
    normalize_provider_name,
)

try:
    import zxingcpp as _zxingcpp  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - ambiente sem zxing-cpp
    _zxingcpp = None

try:
    from PIL import Image as _PilImage  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - ambiente sem Pillow
    _PilImage = None

VisionStage = Literal["barcode", "ocr", "vlm", "none"]
BarcodeDecoder = Callable[[bytes], Sequence[str]]


class VisionAnalyzeResponse(BaseModel):
    """Contrato de resposta do endpoint POST /vision/analyze (ARCHITECTURE.md §6.1)."""

    isbn_candidates: list[str] = Field(default_factory=list)
    ocr_query: OcrQuery | None = None
    vlm_metadata: VlmMetadata | None = None
    stage_used: VisionStage
    sharpness_score: float | None = None
    is_blurry: bool = False
    warnings: list[str] = Field(default_factory=list)


def normalize_isbn_candidates(raw_values: Sequence[str]) -> list[str]:
    """Filtra códigos válidos de livro (ISBN-13/ISBN-10) e descarta EANs genéricos."""
    normalized: list[str] = []
    seen: set[str] = set()
    for raw in raw_values:
        if not raw or not isinstance(raw, str):
            continue
        try:
            isbn13, _ = normalize_isbn(raw)
        except ValueError:
            continue
        if isbn13 not in seen:
            seen.add(isbn13)
            normalized.append(isbn13)
    return normalized


def decode_barcodes_with_zxing(image_bytes: bytes) -> list[str]:
    """Executa leitura de códigos de barras usando ``zxing-cpp`` quando disponível."""
    if _zxingcpp is None:
        return []

    target: object = image_bytes
    if _PilImage is not None:
        try:
            target = _PilImage.open(BytesIO(image_bytes)).convert("RGB")
        except (OSError, ValueError, RuntimeError):
            target = image_bytes

    try:
        results = _zxingcpp.read_barcodes(target)
    except (OSError, ValueError, RuntimeError, TypeError):
        return []

    raw_codes: list[str] = []
    for item in results or []:
        text = getattr(item, "text", None)
        if isinstance(text, str) and text.strip():
            raw_codes.append(text.strip())
    return raw_codes


def create_vlm_adapter(
    provider: str | None = None,
    *,
    model: str | None = None,
    base_url: str | None = None,
    timeout: float = 20.0,
    client: httpx.AsyncClient | None = None,
) -> VlmAdapter:
    """Instancia o adaptador VLM selecionado ou detecta automaticamente o configurado."""
    chosen = provider or os.environ.get("MARC_SCANNER_VLM_PROVIDER")
    if chosen:
        canonical = normalize_provider_name(chosen)
    elif has_vlm_api_key("gemini"):
        canonical = "gemini"
    elif has_vlm_api_key("openai"):
        canonical = "openai"
    elif os.environ.get("OLLAMA_BASE_URL"):
        canonical = "ollama"
    else:
        raise VlmConfigurationError(
            "Nenhum provedor VLM está configurado no cofre de credenciais do sistema."
        )

    if canonical == "gemini":
        return GeminiVlmAdapter(
            model=model,
            base_url=base_url,
            timeout=timeout,
            client=client,
        )
    if canonical == "openai":
        return OpenAiVlmAdapter(
            model=model,
            base_url=base_url,
            timeout=timeout,
            client=client,
        )
    return OllamaVlmAdapter(
        model=model,
        base_url=base_url,
        timeout=max(timeout, 30.0),
        client=client,
    )


async def analyze_cover_image(
    image_bytes: bytes,
    *,
    use_vlm: bool = False,
    vlm_provider: str | None = None,
    vlm_model: str | None = None,
    vlm_base_url: str | None = None,
    preprocess_config: PreprocessConfig | None = None,
    barcode_decoder: BarcodeDecoder | None = None,
    ocr_engine: RapidOcrEngine | None = None,
    vlm_adapter: VlmAdapter | None = None,
    http_client: httpx.AsyncClient | None = None,
) -> VisionAnalyzeResponse:
    """Executa a cascata completa de visão computacional sobre uma imagem de livro."""
    warnings: list[str] = []

    # 1. Pré-validação básica e pré-processamento (garante imagem válida antes da cascata)
    preprocessed = preprocess_image(image_bytes, config=preprocess_config)

    # 2. Camada 1: Barcode fallback (zxing-cpp) sobre a imagem original
    decoder = barcode_decoder or decode_barcodes_with_zxing
    raw_barcodes = list(decoder(image_bytes))
    isbn_candidates = normalize_isbn_candidates(raw_barcodes)
    if isbn_candidates:
        return VisionAnalyzeResponse(
            isbn_candidates=isbn_candidates,
            ocr_query=None,
            vlm_metadata=None,
            stage_used="barcode",
            sharpness_score=round(preprocessed.sharpness_score, 2),
            is_blurry=preprocessed.is_blurry,
            warnings=warnings,
        )

    # 3. Camada 2: RapidOCR (ONNX CPU) — pulado se o frame estiver muito tremido
    ocr_query: OcrQuery | None = None
    if preprocessed.is_blurry:
        warnings.append(
            "Imagem com baixa nitidez detectada pelo Laplaciano; OCR local ignorado para economizar CPU."
        )
    else:
        engine = ocr_engine or RapidOcrEngine()
        ocr_result = engine.run(preprocessed.image_bytes)
        if not ocr_result.engine_available:
            warnings.append(
                "Motor RapidOCR ONNX indisponível neste ambiente; instale rapidocr-onnxruntime para OCR local."
            )
        else:
            ocr_query = ocr_result.query
            if ocr_query.isbn_candidates:
                isbn_candidates = normalize_isbn_candidates(
                    [*isbn_candidates, *ocr_query.isbn_candidates]
                )
            if ocr_query.is_sufficient:
                return VisionAnalyzeResponse(
                    isbn_candidates=isbn_candidates,
                    ocr_query=ocr_query,
                    vlm_metadata=None,
                    stage_used="ocr",
                    sharpness_score=round(preprocessed.sharpness_score, 2),
                    is_blurry=False,
                    warnings=warnings,
                )

    # 4. Camada 3: VLM opcional (acionado apenas se use_vlm=True e OCR insuficiente)
    if use_vlm:
        try:
            adapter = vlm_adapter or create_vlm_adapter(
                provider=vlm_provider,
                model=vlm_model,
                base_url=vlm_base_url,
                client=http_client,
            )
            mime_type = detect_mime_type(image_bytes)
            if mime_type == "application/octet-stream":
                mime_type = "image/jpeg"
            vlm_metadata = await adapter.extract_metadata(
                image_bytes,
                mime_type=mime_type,
            )
            if vlm_metadata.isbn:
                isbn_candidates = normalize_isbn_candidates(
                    [*isbn_candidates, vlm_metadata.isbn]
                )
            return VisionAnalyzeResponse(
                isbn_candidates=isbn_candidates,
                ocr_query=ocr_query,
                vlm_metadata=vlm_metadata,
                stage_used="vlm",
                sharpness_score=round(preprocessed.sharpness_score, 2),
                is_blurry=preprocessed.is_blurry,
                warnings=warnings,
            )
        except VlmError as exc:
            warnings.append(str(exc))

    # Degradação graciosa: devolve OCR parcial se houver texto útil, senão "none"
    has_partial_ocr = bool(ocr_query and (ocr_query.title or ocr_query.raw_text))
    return VisionAnalyzeResponse(
        isbn_candidates=isbn_candidates,
        ocr_query=ocr_query,
        vlm_metadata=None,
        stage_used="ocr" if has_partial_ocr else "none",
        sharpness_score=round(preprocessed.sharpness_score, 2),
        is_blurry=preprocessed.is_blurry,
        warnings=warnings,
    )
