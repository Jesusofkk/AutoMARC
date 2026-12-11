"""Camada 2 — OCR local em CPU (RapidOCR ONNX) e heurística pós-OCR.

Extrai caixas de texto da capa de livros usando ``rapidocr-onnxruntime`` e
agrupa as caixas por altura/posição vertical para inferir uma consulta limpa
de título, autor e editora, além de capturar ISBNs eventualmente impressos.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from io import BytesIO
from typing import Any

from pydantic import BaseModel, Field

from app.marc.isbn import normalize_isbn

try:
    from rapidocr_onnxruntime import RapidOCR as _RapidOCR  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - ambiente sem rapidocr-onnxruntime
    _RapidOCR = None

try:
    import numpy as _np  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - ambiente sem numpy
    _np = None

try:
    from PIL import Image as _PilImage  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - ambiente sem Pillow
    _PilImage = None

# Padrões para identificar candidatos de ISBN no texto livre da capa/contracapa
_ISBN_LABEL_RE = re.compile(r"(?:ISBN(?:-1[03])?\s*[:#]?\s*)([0-9Xx][0-9Xx\s\-]{8,20})", re.IGNORECASE)
_ISBN_RAW_13_RE = re.compile(r"\b(97[89][\d\s\-]{10,16})\b")
_ISBN_RAW_10_RE = re.compile(r"\b(\d[\d\s\-]{8,12}[\dXx])\b")

# Selos e termos típicos de rodapé editorial em português e inglês
_PUBLISHER_KEYWORDS = (
    "editora",
    "edições",
    "edicoes",
    "companhia das letras",
    "penguin",
    "rocco",
    "record",
    "objetiva",
    "intrínseca",
    "intrinseca",
    "sextante",
    "arqueiro",
    "l&pm",
    "martins fontes",
    "saraiva",
    "atlas",
    "pearson",
    "novatec",
    "o'reilly",
    "oreilly",
    "harpercollins",
    "darkside",
    "todavia",
    "fósforo",
    "fosforo",
    "zahar",
    "globo livros",
    "planeta",
    "record",
    "bertrand",
    "civilização brasileira",
    "civilizacao brasileira",
    "tica",
    "ática",
    "moderna",
    "press",
    "books",
    "publicações",
    "publicacoes",
)

# Selos promocionais / ruído comum em capas que não pertencem a título/autor
_NOISE_PATTERNS = (
    re.compile(r"^best[\s\-]?seller", re.IGNORECASE),
    re.compile(r"^(?:nova\s+)?edi[çc][ãa]o(?:\s+(?:especial|revista|ampliada|definitiva))?$", re.IGNORECASE),
    re.compile(r"^r\$\s*\d+", re.IGNORECASE),
    re.compile(r"^isbn\b", re.IGNORECASE),
    re.compile(r"^\d+[\s\-\.]*\d*$"),
    re.compile(r"^(?:vol\.?|volume|tomo)\s*\d+$", re.IGNORECASE),
    re.compile(r"^mais\s+de\s+\d+", re.IGNORECASE),
    re.compile(r"^pr[êe]mio\b", re.IGNORECASE),
)

_AUTHOR_PREFIX_RE = re.compile(r"^(?:por|de|by|autor(?:a)?\s*:)\s+", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")


class OcrBox(BaseModel):
    """Caixa delimitadora retornada pelo motor OCR."""

    bbox: list[list[float]]
    text: str
    confidence: float = Field(ge=0.0, le=1.0)

    @property
    def left_x(self) -> float:
        return min((point[0] for point in self.bbox), default=0.0)

    @property
    def right_x(self) -> float:
        return max((point[0] for point in self.bbox), default=0.0)

    @property
    def top_y(self) -> float:
        return min((point[1] for point in self.bbox), default=0.0)

    @property
    def bottom_y(self) -> float:
        return max((point[1] for point in self.bbox), default=0.0)

    @property
    def width(self) -> float:
        return max(0.0, self.right_x - self.left_x)

    @property
    def height(self) -> float:
        return max(0.0, self.bottom_y - self.top_y)

    @property
    def center_y(self) -> float:
        return (self.top_y + self.bottom_y) / 2.0


class OcrQuery(BaseModel):
    """Consulta bibliográfica montada pela heurística pós-OCR."""

    title: str | None = None
    author: str | None = None
    publisher: str | None = None
    raw_text: str = ""
    mean_confidence: float = Field(default=0.0, ge=0.0, le=1.0)
    is_sufficient: bool = False
    isbn_candidates: list[str] = Field(default_factory=list)


class OcrResult(BaseModel):
    """Resultado completo da execução do RapidOCR sobre uma capa."""

    boxes: list[OcrBox] = Field(default_factory=list)
    query: OcrQuery = Field(default_factory=OcrQuery)
    engine_available: bool = True


def _clean_text(value: str) -> str:
    return _SPACE_RE.sub(" ", value).strip()


def extract_isbns_from_text(text: str) -> list[str]:
    """Extrai e normaliza ISBNs válidos (ISBN-13) presentes em texto livre."""
    candidates: list[str] = []
    seen: set[str] = set()

    def _try_add(raw_value: str) -> None:
        cleaned = re.sub(r"[^0-9Xx]", "", raw_value)
        for length in (13, 10):
            if len(cleaned) >= length:
                snippet = cleaned[:length]
                try:
                    isbn13, _ = normalize_isbn(snippet)
                except ValueError:
                    continue
                if isbn13 not in seen:
                    seen.add(isbn13)
                    candidates.append(isbn13)
                return

    for pattern in (_ISBN_LABEL_RE, _ISBN_RAW_13_RE, _ISBN_RAW_10_RE):
        for match in pattern.finditer(text):
            _try_add(match.group(1))
    return candidates


def _is_noise_line(text: str) -> bool:
    stripped = _clean_text(text)
    if len(re.sub(r"[^A-Za-zÀ-ÖØ-öø-ÿ0-9]", "", stripped)) < 2:
        return True
    return any(pattern.search(stripped) for pattern in _NOISE_PATTERNS)


def _looks_like_publisher(text: str) -> bool:
    lowered = text.casefold()
    return any(keyword in lowered for keyword in _PUBLISHER_KEYWORDS)


def _looks_like_person_name(text: str) -> bool:
    cleaned = _AUTHOR_PREFIX_RE.sub("", _clean_text(text))
    words = [word for word in cleaned.split(" ") if word]
    if not 1 <= len(words) <= 6:
        return False
    # Nomes de autores raramente contêm dígitos ou pontuação longa
    if any(char.isdigit() for char in cleaned):
        return False
    alpha_chars = sum(1 for char in cleaned if char.isalpha())
    return alpha_chars >= 4


def extract_book_query_from_boxes(
    boxes: Sequence[OcrBox],
    *,
    min_confidence: float = 0.60,
    min_box_confidence: float = 0.25,
) -> OcrQuery:
    """Agrupa caixas OCR por tamanho de fonte e posição para montar título/autor/editora.

    Heurística conforme ARCHITECTURE.md Seção 4.2:
    - Caixas com maior altura delimitadora compõem o título principal.
    - Caixas no terço inferior ou com selo editorial identificam a editora.
    - Caixas intermediárias de aspecto nominal identificam o autor.
    """
    valid_boxes: list[OcrBox] = []
    for box in boxes:
        cleaned = _clean_text(box.text)
        if not cleaned or box.confidence < min_box_confidence:
            continue
        valid_boxes.append(box.model_copy(update={"text": cleaned}))

    if not valid_boxes:
        return OcrQuery()

    ordered_all = sorted(valid_boxes, key=lambda b: (b.top_y, b.left_x))
    raw_text = "\n".join(box.text for box in ordered_all)
    isbn_candidates = extract_isbns_from_text(raw_text)
    mean_confidence = sum(box.confidence for box in valid_boxes) / len(valid_boxes)

    # Remove ruídos promocionais/ISBNs para inferir título, autor e editora
    content_boxes = [box for box in ordered_all if not _is_noise_line(box.text)]
    if not content_boxes:
        return OcrQuery(
            raw_text=raw_text,
            mean_confidence=round(mean_confidence, 4),
            is_sufficient=bool(isbn_candidates),
            isbn_candidates=isbn_candidates,
        )

    max_height = max((box.height for box in content_boxes), default=1.0) or 1.0
    max_y = max((box.bottom_y for box in content_boxes), default=1.0) or 1.0
    min_y = min((box.top_y for box in content_boxes), default=0.0)
    span_y = max(1.0, max_y - min_y)

    # 1. Identifica editora primeiro (keywords editoriais ou rodapé de fonte pequena)
    publisher_boxes: list[OcrBox] = []
    remaining_after_pub: list[OcrBox] = []
    for box in content_boxes:
        rel_y = (box.center_y - min_y) / span_y
        is_small = box.height < max_height * 0.65
        is_publisher_keyword = _looks_like_publisher(box.text) and (
            is_small or len(content_boxes) > 1
        )
        is_footer_publisher = (
            len(content_boxes) >= 3
            and rel_y >= 0.78
            and box.height <= max_height * 0.48
        )
        if is_publisher_keyword or is_footer_publisher:
            publisher_boxes.append(box)
        else:
            remaining_after_pub.append(box)

    if not remaining_after_pub:
        remaining_after_pub = content_boxes
        publisher_boxes = []

    # 2. Caixas com maior altura formam o título
    title_max_height = max((box.height for box in remaining_after_pub), default=1.0) or 1.0
    title_threshold = title_max_height * 0.72
    title_boxes = [box for box in remaining_after_pub if box.height >= title_threshold]
    author_candidates = [box for box in remaining_after_pub if box.height < title_threshold]

    # Se todas as caixas tiverem altura semelhante (ex.: capa uniforme), a primeira
    # faixa superior maior fica como título e as subsequentes podem indicar autor.
    if len(title_boxes) > 3 and not author_candidates:
        title_boxes_sorted = sorted(title_boxes, key=lambda b: (b.top_y, b.left_x))
        title_boxes = title_boxes_sorted[:2]
        author_candidates = title_boxes_sorted[2:]

    title_boxes.sort(key=lambda b: (b.top_y, b.left_x))
    title = _clean_text(" ".join(box.text for box in title_boxes)) or None

    # 3. Seleciona autor entre caixas de altura média com perfil nominal
    author: str | None = None
    if author_candidates:
        # Prioriza caixas com prefixo explícito ("por ..."), depois maior altura * confiança
        explicit = [box for box in author_candidates if _AUTHOR_PREFIX_RE.match(box.text)]
        pool = explicit or [box for box in author_candidates if _looks_like_person_name(box.text)]
        if pool:
            best_author = max(pool, key=lambda b: (b.height * b.confidence, -b.top_y))
            author = _clean_text(_AUTHOR_PREFIX_RE.sub("", best_author.text)) or None

    publisher: str | None = None
    if publisher_boxes:
        publisher_boxes.sort(key=lambda b: (b.top_y, b.left_x))
        publisher = _clean_text(" ".join(box.text for box in publisher_boxes)) or None

    has_meaningful_title = bool(title and len(re.sub(r"[^A-Za-zÀ-ÖØ-öø-ÿ0-9]", "", title)) >= 3)
    is_sufficient = bool(
        isbn_candidates
        or (
            has_meaningful_title
            and mean_confidence >= min_confidence
            and (author is not None or (mean_confidence >= 0.75 and len(title or "") >= 6))
        )
    )

    return OcrQuery(
        title=title,
        author=author,
        publisher=publisher,
        raw_text=raw_text,
        mean_confidence=round(mean_confidence, 4),
        is_sufficient=is_sufficient,
        isbn_candidates=isbn_candidates,
    )


def _normalize_rapidocr_output(raw_output: Any) -> list[OcrBox]:
    """Normaliza saídas do RapidOCR (tupla clássica ou objeto RapidOCROutput)."""
    if raw_output is None:
        return []

    # Formato RapidOCR v2+: objeto com atributos boxes, txts e scores
    if hasattr(raw_output, "boxes") and hasattr(raw_output, "txts") and hasattr(raw_output, "scores"):
        raw_boxes = raw_output.boxes or []
        raw_txts = raw_output.txts or []
        raw_scores = raw_output.scores or []
        normalized: list[OcrBox] = []
        for bbox, text, score in zip(raw_boxes, raw_txts, raw_scores):
            points = [[float(pt[0]), float(pt[1])] for pt in bbox]
            conf = max(0.0, min(1.0, float(score)))
            normalized.append(OcrBox(bbox=points, text=str(text), confidence=conf))
        return normalized

    # Formato RapidOCR v1: (result_list, elapse)
    items = raw_output[0] if isinstance(raw_output, tuple) and raw_output else raw_output
    if not items:
        return []

    parsed: list[OcrBox] = []
    for entry in items:
        if not isinstance(entry, (list, tuple)) or len(entry) < 3:
            continue
        bbox_raw, text_raw, score_raw = entry[0], entry[1], entry[2]
        points = [[float(pt[0]), float(pt[1])] for pt in bbox_raw]
        conf = max(0.0, min(1.0, float(score_raw)))
        parsed.append(OcrBox(bbox=points, text=str(text_raw), confidence=conf))
    return parsed


class RapidOcrEngine:
    """Wrapper leve em CPU sobre ``rapidocr-onnxruntime`` com suporte a mocks."""

    def __init__(
        self,
        engine: Callable[[Any], Any] | None = None,
        *,
        min_confidence: float = 0.60,
    ) -> None:
        self._engine = engine
        self._min_confidence = min_confidence

    @property
    def is_available(self) -> bool:
        return self._engine is not None or _RapidOCR is not None

    def _get_engine(self) -> Callable[[Any], Any] | None:
        if self._engine is not None:
            return self._engine
        if _RapidOCR is None:
            return None
        self._engine = _RapidOCR()
        return self._engine

    @staticmethod
    def _prepare_input(image_bytes: bytes) -> Any:
        if _PilImage is not None and _np is not None:
            try:
                img = _PilImage.open(BytesIO(image_bytes)).convert("RGB")
                return _np.array(img)
            except (OSError, ValueError, RuntimeError):
                return image_bytes
        return image_bytes

    def run(self, image_bytes: bytes) -> OcrResult:
        """Executa o motor RapidOCR nos bytes da imagem e aplica a heurística pós-OCR."""
        engine = self._get_engine()
        if engine is None:
            return OcrResult(boxes=[], query=OcrQuery(), engine_available=False)

        payload = self._prepare_input(image_bytes)
        raw_output = engine(payload)
        boxes = _normalize_rapidocr_output(raw_output)
        query = extract_book_query_from_boxes(boxes, min_confidence=self._min_confidence)
        return OcrResult(boxes=boxes, query=query, engine_available=True)
