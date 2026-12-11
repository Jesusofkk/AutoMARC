"""Pré-processamento de imagens de capas para OCR e visão computacional.

Implementa detecção de nitidez via variância do Laplaciano, correção de
orientação EXIF, redimensionamento seguro e ajuste adaptativo de contraste
(CLAHE), usando OpenCV + Pillow quando disponíveis e um fallback determinístico
em Python puro para ambientes enxutos ou de teste.
"""

from __future__ import annotations

import math
import struct
import zlib
from dataclasses import dataclass
from io import BytesIO
from typing import Any, Literal, cast

try:
    import numpy as _np  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - ambiente sem numpy
    _np = None

try:
    import cv2 as _cv2  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - ambiente sem opencv-python-headless
    _cv2 = None

try:
    from PIL import Image as _PilImage  # type: ignore[import-not-found]
    from PIL import ImageOps as _PilImageOps  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - ambiente sem Pillow
    _PilImage = None
    _PilImageOps = None

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


class InvalidImageError(ValueError):
    """Erro levantado quando o arquivo enviado não é uma imagem válida."""


@dataclass(frozen=True, slots=True)
class PreprocessConfig:
    """Parâmetros de pré-processamento para o pipeline de visão."""

    blur_threshold: float = 80.0
    clahe_clip_limit: float = 2.0
    clahe_tile_grid_size: tuple[int, int] = (8, 8)
    max_dimension: int = 1600
    auto_rotate: bool = True


@dataclass(frozen=True, slots=True)
class PreprocessResult:
    """Saída do pré-processamento com métricas de nitidez e imagem tratada."""

    image_bytes: bytes
    width: int
    height: int
    sharpness_score: float
    is_blurry: bool
    clahe_applied: bool
    rotated: bool
    backend_used: Literal["opencv", "pillow", "pure_python"]


def detect_mime_type(image_bytes: bytes) -> str:
    """Identifica o tipo MIME básico pelos magic bytes da imagem."""
    if image_bytes.startswith(_PNG_SIGNATURE):
        return "image/png"
    if image_bytes.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if image_bytes.startswith(b"RIFF") and image_bytes[8:12] == b"WEBP":
        return "image/webp"
    if image_bytes.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if image_bytes.startswith(b"BM"):
        return "image/bmp"
    return "application/octet-stream"


def _paeth_predictor(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _decode_png_grayscale(image_bytes: bytes) -> tuple[list[list[int]], int, int]:
    """Decodifica PNG 8-bit (grayscale, RGB ou RGBA) em matriz de luminância."""
    if not image_bytes.startswith(_PNG_SIGNATURE):
        raise InvalidImageError("Formato de imagem não suportado sem Pillow instalado.")

    offset = 8
    width = 0
    height = 0
    bit_depth = 0
    color_type = 0
    idat_chunks: list[bytes] = []

    while offset + 8 <= len(image_bytes):
        length = struct.unpack(">I", image_bytes[offset : offset + 4])[0]
        chunk_type = image_bytes[offset + 4 : offset + 8]
        data_start = offset + 8
        data_end = data_start + length
        if data_end + 4 > len(image_bytes):
            raise InvalidImageError("Arquivo PNG truncado ou corrompido.")
        chunk_data = image_bytes[data_start:data_end]
        offset = data_end + 4

        if chunk_type == b"IHDR":
            if length != 13:
                raise InvalidImageError("Cabeçalho IHDR inválido no arquivo PNG.")
            width, height, bit_depth, color_type, compression, filter_method, interlace = struct.unpack(
                ">IIBBBBB", chunk_data
            )
            if compression != 0 or filter_method != 0 or interlace != 0 or bit_depth != 8:
                raise InvalidImageError("PNG com configuração não suportada pelo decodificador básico.")
        elif chunk_type == b"IDAT":
            idat_chunks.append(chunk_data)
        elif chunk_type == b"IEND":
            break

    if width <= 0 or height <= 0 or not idat_chunks:
        raise InvalidImageError("Arquivo PNG sem dados de imagem válidos.")

    channels_map = {0: 1, 2: 3, 4: 2, 6: 4}
    if color_type not in channels_map:
        raise InvalidImageError("Espaço de cor PNG não suportado sem Pillow.")
    bpp = channels_map[color_type]

    try:
        raw = zlib.decompress(b"".join(idat_chunks))
    except zlib.error as exc:
        raise InvalidImageError("Falha ao descomprimir dados da imagem PNG.") from exc

    stride = width * bpp
    expected_len = height * (stride + 1)
    if len(raw) < expected_len:
        raise InvalidImageError("Dados descomprimidos do PNG estão incompletos.")

    recon_rows: list[bytearray] = []
    pos = 0
    for row_idx in range(height):
        filter_type = raw[pos]
        pos += 1
        scanline = raw[pos : pos + stride]
        pos += stride
        recon = bytearray(stride)
        prev = recon_rows[row_idx - 1] if row_idx > 0 else bytearray(stride)

        for i in range(stride):
            x = scanline[i]
            left = recon[i - bpp] if i >= bpp else 0
            up = prev[i]
            up_left = prev[i - bpp] if i >= bpp else 0

            if filter_type == 0:
                val = x
            elif filter_type == 1:
                val = (x + left) & 0xFF
            elif filter_type == 2:
                val = (x + up) & 0xFF
            elif filter_type == 3:
                val = (x + ((left + up) >> 1)) & 0xFF
            elif filter_type == 4:
                val = (x + _paeth_predictor(left, up, up_left)) & 0xFF
            else:
                raise InvalidImageError("Filtro PNG desconhecido.")
            recon[i] = val
        recon_rows.append(recon)

    gray: list[list[int]] = []
    for recon in recon_rows:
        row: list[int] = []
        if bpp in (1, 2):
            for x in range(width):
                row.append(recon[x * bpp])
        else:
            for x in range(width):
                base = x * bpp
                lum = round(0.299 * recon[base] + 0.587 * recon[base + 1] + 0.114 * recon[base + 2])
                row.append(max(0, min(255, lum)))
        gray.append(row)
    return gray, width, height


def encode_grayscale_png(matrix: list[list[int]]) -> bytes:
    """Codifica uma matriz 2D (0..255) em um arquivo PNG grayscale válido."""
    height = len(matrix)
    width = len(matrix[0]) if height > 0 else 0
    if width == 0 or height == 0:
        raise InvalidImageError("Matriz de imagem vazia não pode ser codificada em PNG.")

    def _chunk(chunk_type: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    raw_lines = bytearray()
    for row in matrix:
        raw_lines.append(0)
        raw_lines.extend(max(0, min(255, int(px))) for px in row)
    compressed = zlib.compress(bytes(raw_lines), level=6)
    return _PNG_SIGNATURE + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", compressed) + _chunk(b"IEND", b"")


def _to_2d_int_matrix(grayscale: Any) -> list[list[int]]:
    """Converte matriz 2D ou ndarray em lista de listas de inteiros 0..255."""
    if hasattr(grayscale, "tolist"):
        converted = grayscale.tolist()
        if isinstance(converted, list) and converted and isinstance(converted[0], list):
            return [[int(v) for v in row] for row in converted]
    if isinstance(grayscale, list) and grayscale and isinstance(grayscale[0], list):
        return [[int(v) for v in row] for row in grayscale]
    raise InvalidImageError("Matriz de luminância inválida para pré-processamento.")


def compute_laplacian_variance(grayscale: Any) -> float:
    """Calcula a variância do Laplaciano para estimar foco/nitidez da imagem.

    Valores baixos indicam imagem tremida ou sem detalhes de borda; valores altos
    indicam contornos nítidos adequados para leitura OCR.
    """
    if _cv2 is not None and _np is not None and isinstance(grayscale, _np.ndarray):
        laplacian = _cv2.Laplacian(grayscale, _cv2.CV_64F)
        return float(laplacian.var())

    matrix = _to_2d_int_matrix(grayscale)
    height = len(matrix)
    width = len(matrix[0]) if height > 0 else 0
    if height < 3 or width < 3:
        return 0.0

    values: list[float] = []
    for y in range(1, height - 1):
        row_up = matrix[y - 1]
        row_cur = matrix[y]
        row_dn = matrix[y + 1]
        for x in range(1, width - 1):
            lap = (
                row_up[x]
                + row_dn[x]
                + row_cur[x - 1]
                + row_cur[x + 1]
                - 4 * row_cur[x]
            )
            values.append(float(lap))

    if not values:
        return 0.0
    mean = sum(values) / len(values)
    return sum((val - mean) ** 2 for val in values) / len(values)


def apply_clahe(
    grayscale: Any,
    *,
    clip_limit: float = 2.0,
    tile_grid_size: tuple[int, int] = (8, 8),
) -> Any:
    """Aplica equalização adaptativa de histograma com corte de contraste (CLAHE)."""
    if _cv2 is not None and _np is not None and isinstance(grayscale, _np.ndarray):
        clahe = _cv2.createCLAHE(clipLimit=clip_limit, tileGridSize=tile_grid_size)
        return clahe.apply(grayscale)

    matrix = _to_2d_int_matrix(grayscale)
    height = len(matrix)
    width = len(matrix[0]) if height > 0 else 0
    if height == 0 or width == 0:
        return matrix

    grid_x = max(1, min(tile_grid_size[0], width))
    grid_y = max(1, min(tile_grid_size[1], height))
    tile_w = math.ceil(width / grid_x)
    tile_h = math.ceil(height / grid_y)

    # Constrói tabelas de mapeamento (CDF) por bloco
    cdfs: list[list[list[int]]] = []
    for ty in range(grid_y):
        y0 = ty * tile_h
        y1 = min(height, y0 + tile_h)
        row_cdfs: list[list[int]] = []
        for tx in range(grid_x):
            x0 = tx * tile_w
            x1 = min(width, x0 + tile_w)
            hist = [0] * 256
            total = 0
            for y in range(y0, y1):
                for x in range(x0, x1):
                    hist[max(0, min(255, matrix[y][x]))] += 1
                    total += 1
            if total == 0:
                row_cdfs.append(list(range(256)))
                continue

            clip_pixels = max(1, round(clip_limit * (total / 256.0)))
            excess = 0
            for i in range(256):
                if hist[i] > clip_pixels:
                    excess += hist[i] - clip_pixels
                    hist[i] = clip_pixels
            redistribute = excess // 256
            remainder = excess % 256
            for i in range(256):
                hist[i] += redistribute + (1 if i < remainder else 0)

            cdf = [0] * 256
            acc = 0
            cdf_min = 0
            for i in range(256):
                acc += hist[i]
                if cdf_min == 0 and acc > 0:
                    cdf_min = acc
                denom = max(1, total - cdf_min)
                cdf[i] = max(0, min(255, round(((acc - cdf_min) / denom) * 255.0)))
            row_cdfs.append(cdf)
        cdfs.append(row_cdfs)

    enhanced: list[list[int]] = []
    for y in range(height):
        ty = min(grid_y - 1, y // tile_h)
        row_out: list[int] = []
        for x in range(width):
            tx = min(grid_x - 1, x // tile_w)
            px = max(0, min(255, matrix[y][x]))
            row_out.append(cdfs[ty][tx][px])
        enhanced.append(row_out)
    return enhanced


def _resize_matrix_nearest(matrix: list[list[int]], max_dimension: int) -> tuple[list[list[int]], int, int]:
    """Redimensiona matriz grayscale preservando proporção quando exceder o limite."""
    height = len(matrix)
    width = len(matrix[0]) if height > 0 else 0
    longest = max(width, height)
    if longest <= max_dimension or max_dimension <= 0:
        return matrix, width, height

    scale = max_dimension / float(longest)
    new_w = max(1, round(width * scale))
    new_h = max(1, round(height * scale))
    resized: list[list[int]] = []
    for ny in range(new_h):
        sy = min(height - 1, int(ny / scale))
        src_row = matrix[sy]
        resized.append([src_row[min(width - 1, int(nx / scale))] for nx in range(new_w)])
    return resized, new_w, new_h


def preprocess_image(
    image_bytes: bytes,
    config: PreprocessConfig | None = None,
) -> PreprocessResult:
    """Executa o pré-processamento completo da imagem capturada.

    Etapas:
    1. Validação e abertura da imagem (Pillow ou decodificador PNG puro).
    2. Correção automática de rotação EXIF quando disponível.
    3. Redimensionamento proporcional para limitar custo de CPU.
    4. Cálculo da nitidez pela variância do Laplaciano.
    5. Ajuste adaptativo de contraste (CLAHE) para capas com iluminação difícil.
    """
    if not image_bytes:
        raise InvalidImageError("A imagem enviada está vazia.")

    cfg = config or PreprocessConfig()
    rotated = False

    # Caminho principal: Pillow (+ OpenCV se disponível)
    if _PilImage is not None:
        try:
            pil_image = _PilImage.open(BytesIO(image_bytes))
            pil_image.load()
        except Exception as exc:
            raise InvalidImageError("Não foi possível abrir o arquivo como uma imagem válida.") from exc

        orig_size = pil_image.size
        if cfg.auto_rotate and _PilImageOps is not None:
            transposed = _PilImageOps.exif_transpose(pil_image)
            if transposed is not None:
                rotated = transposed.size != orig_size
                pil_image = transposed

        width, height = pil_image.size
        longest = max(width, height)
        if cfg.max_dimension > 0 and longest > cfg.max_dimension:
            scale = cfg.max_dimension / float(longest)
            new_size = (max(1, round(width * scale)), max(1, round(height * scale)))
            resample = getattr(_PilImage, "Resampling", _PilImage).LANCZOS
            pil_image = pil_image.resize(new_size, resample)
            width, height = pil_image.size

        rgb_image = pil_image.convert("RGB")
        gray_image = rgb_image.convert("L")

        if _cv2 is not None and _np is not None:
            gray_arr = _np.array(gray_image, dtype=_np.uint8)
            sharpness = compute_laplacian_variance(gray_arr)
            rgb_arr = _np.array(rgb_image, dtype=_np.uint8)
            lab_arr = _cv2.cvtColor(rgb_arr, _cv2.COLOR_RGB2LAB)
            l_channel, a_channel, b_channel = _cv2.split(lab_arr)
            l_clahe = apply_clahe(
                l_channel,
                clip_limit=cfg.clahe_clip_limit,
                tile_grid_size=cfg.clahe_tile_grid_size,
            )
            merged_lab = _cv2.merge((l_clahe, a_channel, b_channel))
            enhanced_rgb = _cv2.cvtColor(merged_lab, _cv2.COLOR_LAB2RGB)
            out_img = _PilImage.fromarray(enhanced_rgb)
            buffer = BytesIO()
            out_img.save(buffer, format="PNG")
            return PreprocessResult(
                image_bytes=buffer.getvalue(),
                width=width,
                height=height,
                sharpness_score=sharpness,
                is_blurry=sharpness < cfg.blur_threshold,
                clahe_applied=True,
                rotated=rotated,
                backend_used="opencv",
            )

        # Pillow sem OpenCV: calcula Laplaciano e CLAHE sobre matriz de luminância
        pixels = list(gray_image.getdata())
        matrix = [pixels[row * width : (row + 1) * width] for row in range(height)]
        sharpness = compute_laplacian_variance(matrix)
        enhanced_matrix = cast(
            list[list[int]],
            apply_clahe(
                matrix,
                clip_limit=cfg.clahe_clip_limit,
                tile_grid_size=cfg.clahe_tile_grid_size,
            ),
        )
        flat = bytes(px for row in enhanced_matrix for px in row)
        out_gray = _PilImage.frombytes("L", (width, height), flat)
        buffer = BytesIO()
        out_gray.save(buffer, format="PNG")
        return PreprocessResult(
            image_bytes=buffer.getvalue(),
            width=width,
            height=height,
            sharpness_score=sharpness,
            is_blurry=sharpness < cfg.blur_threshold,
            clahe_applied=True,
            rotated=rotated,
            backend_used="pillow",
        )

    # Caminho fallback em Python puro (sem Pillow nem OpenCV instalados)
    mime = detect_mime_type(image_bytes)
    if mime == "image/png":
        matrix, width, height = _decode_png_grayscale(image_bytes)
        matrix, width, height = _resize_matrix_nearest(matrix, cfg.max_dimension)
        sharpness = compute_laplacian_variance(matrix)
        enhanced_matrix = cast(
            list[list[int]],
            apply_clahe(
                matrix,
                clip_limit=cfg.clahe_clip_limit,
                tile_grid_size=cfg.clahe_tile_grid_size,
            ),
        )
        return PreprocessResult(
            image_bytes=encode_grayscale_png(enhanced_matrix),
            width=width,
            height=height,
            sharpness_score=sharpness,
            is_blurry=sharpness < cfg.blur_threshold,
            clahe_applied=True,
            rotated=False,
            backend_used="pure_python",
        )

    if mime in ("image/jpeg", "image/webp", "image/gif", "image/bmp"):
        # Sem Pillow não é possível decodificar JPEG/WEBP para pixels; preserva bytes
        # originais com nitidez estimada para permitir cascata de OCR/VLM.
        return PreprocessResult(
            image_bytes=image_bytes,
            width=0,
            height=0,
            sharpness_score=cfg.blur_threshold,
            is_blurry=False,
            clahe_applied=False,
            rotated=False,
            backend_used="pure_python",
        )

    raise InvalidImageError("Arquivo enviado não corresponde a uma imagem suportada.")
