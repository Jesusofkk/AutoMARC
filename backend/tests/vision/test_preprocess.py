"""Testes de pré-processamento de imagem: nitidez (Laplaciano), CLAHE e mocks Pillow."""

from __future__ import annotations

from io import BytesIO
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from app.vision import preprocess as preprocess_mod
from app.vision.preprocess import (
    InvalidImageError,
    PreprocessConfig,
    apply_clahe,
    compute_laplacian_variance,
    detect_mime_type,
    encode_grayscale_png,
    preprocess_image,
)


def _uniform_png(width: int = 32, height: int = 32, value: int = 128) -> bytes:
    return encode_grayscale_png([[value for _ in range(width)] for _ in range(height)])


def _checkerboard_png(width: int = 32, height: int = 32) -> bytes:
    matrix = [
        [255 if (x + y) % 2 == 0 else 0 for x in range(width)]
        for y in range(height)
    ]
    return encode_grayscale_png(matrix)


def _low_contrast_gradient_png(width: int = 32, height: int = 32) -> bytes:
    matrix = [
        [100 + ((x + y) % 20) for x in range(width)]
        for y in range(height)
    ]
    return encode_grayscale_png(matrix)


def test_laplaciano_diferencia_imagem_borrada_de_nitida() -> None:
    blurry = [[120 for _ in range(24)] for _ in range(24)]
    sharp = [
        [255 if (x % 2 == 0) ^ (y % 2 == 0) else 0 for x in range(24)]
        for y in range(24)
    ]

    blurry_var = compute_laplacian_variance(blurry)
    sharp_var = compute_laplacian_variance(sharp)

    assert blurry_var == 0.0
    assert sharp_var > 1000.0


def test_clahe_expande_faixa_dinamica_de_imagem_baixo_contraste() -> None:
    low_contrast = [[100 + ((x * 3 + y) % 25) for x in range(32)] for y in range(32)]
    orig_values = [px for row in low_contrast for px in row]

    enhanced = apply_clahe(low_contrast, clip_limit=2.0, tile_grid_size=(4, 4))
    new_values = [px for row in enhanced for px in row]

    assert len(enhanced) == 32
    assert len(enhanced[0]) == 32
    assert (max(new_values) - min(new_values)) > (max(orig_values) - min(orig_values))
    assert min(new_values) >= 0 and max(new_values) <= 255


def test_preprocess_image_detecta_nitidez_e_aplica_clahe_em_png() -> None:
    sharp_result = preprocess_image(_checkerboard_png(), PreprocessConfig(blur_threshold=80.0))
    assert sharp_result.width == 32
    assert sharp_result.height == 32
    assert sharp_result.sharpness_score > 80.0
    assert sharp_result.is_blurry is False
    assert sharp_result.clahe_applied is True
    assert sharp_result.image_bytes.startswith(b"\x89PNG\r\n\x1a\n")

    blurry_result = preprocess_image(_uniform_png(), PreprocessConfig(blur_threshold=80.0))
    assert blurry_result.sharpness_score == 0.0
    assert blurry_result.is_blurry is True


def test_preprocess_image_redimensiona_imagem_acima_do_limite() -> None:
    png = _low_contrast_gradient_png(width=64, height=32)
    result = preprocess_image(png, PreprocessConfig(max_dimension=16))

    assert result.width == 16
    assert result.height == 8
    assert result.clahe_applied is True


def test_preprocess_image_rejeita_vazio_ou_arquivo_corrompido() -> None:
    with pytest.raises(InvalidImageError, match="vazia"):
        preprocess_image(b"")

    with pytest.raises(InvalidImageError):
        preprocess_image(b"nao-eh-uma-imagem-valida")


def test_detect_mime_type_identifica_formatos_principais() -> None:
    assert detect_mime_type(_uniform_png(4, 4)) == "image/png"
    assert detect_mime_type(b"\xff\xd8\xff\xe0jpg") == "image/jpeg"
    assert detect_mime_type(b"RIFF\x00\x00\x00\x00WEBP") == "image/webp"
    assert detect_mime_type(b"desconhecido") == "application/octet-stream"


def test_preprocess_image_caminho_pillow_mockado_com_exif_rotate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Valida a integração com Pillow (rotação EXIF + conversão + CLAHE) via mock."""
    fake_gray_pixels = [255 if (x + y) % 2 == 0 else 0 for y in range(16) for x in range(16)]

    fake_out = MagicMock()
    fake_out.save.side_effect = lambda buf, format="PNG": buf.write(_checkerboard_png(16, 16))

    fake_gray = MagicMock()
    fake_gray.getdata.return_value = fake_gray_pixels

    fake_rgb = MagicMock()
    fake_rgb.convert.return_value = fake_gray

    fake_rotated = MagicMock()
    fake_rotated.size = (16, 16)
    fake_rotated.convert.return_value = fake_rgb

    fake_opened = MagicMock()
    fake_opened.size = (16, 20)
    fake_opened.load.return_value = None

    fake_pil_image = SimpleNamespace(
        open=MagicMock(return_value=fake_opened),
        frombytes=MagicMock(return_value=fake_out),
        Resampling=SimpleNamespace(LANCZOS=1),
    )
    fake_pil_ops = SimpleNamespace(exif_transpose=MagicMock(return_value=fake_rotated))

    monkeypatch.setattr(preprocess_mod, "_PilImage", fake_pil_image)
    monkeypatch.setattr(preprocess_mod, "_PilImageOps", fake_pil_ops)
    monkeypatch.setattr(preprocess_mod, "_cv2", None)

    result = preprocess_image(BytesIO(b"\xff\xd8\xffmock-jpeg").getvalue())
    assert result.backend_used == "pillow"
    assert result.rotated is True
    assert result.is_blurry is False
    assert result.sharpness_score > 80.0
    assert result.clahe_applied is True
    fake_pil_ops.exif_transpose.assert_called_once_with(fake_opened)
    fake_pil_image.frombytes.assert_called_once()
