import argparse
from pathlib import Path
import sys

from PyInstaller.building.api import EXE, PYZ
from PyInstaller.building.build_main import Analysis
from PyInstaller.utils.hooks import collect_data_files


argumentos = argparse.ArgumentParser(description="Empacota o sidecar local em um executável.")
argumentos.add_argument("--target-triple", required=True)
argumentos.add_argument("--yaz-client", type=Path, required=True)
argumentos.add_argument("--yaz-license", type=Path)
opcoes = argumentos.parse_args()

backend = Path(SPECPATH)
yaz_client = opcoes.yaz_client.resolve(strict=True)
binarios = [(str(yaz_client), "yaz")]
if sys.platform == "win32":
    binarios.extend((str(dll), "yaz") for dll in sorted(yaz_client.parent.glob("*.dll")))

# Mantém os modelos e a configuração nos caminhos usados pelo RapidOCR.
dados = collect_data_files("rapidocr_onnxruntime")
if not any(Path(origem).suffix == ".onnx" for origem, _ in dados):
    raise SystemExit("Os modelos ONNX do RapidOCR não foram encontrados.")
if opcoes.yaz_license:
    dados.append((str(opcoes.yaz_license.resolve(strict=True)), "yaz"))

analise = Analysis(
    [str(backend / "app" / "api" / "main.py")],
    pathex=[str(backend)],
    binaries=binarios,
    datas=dados,
    hiddenimports=[
        "rapidocr_onnxruntime",
        "uvicorn.lifespan.on",
        "uvicorn.logging",
        "uvicorn.loops.auto",
        "uvicorn.protocols.http.auto",
        "uvicorn.protocols.websockets.auto",
        "zxingcpp",
        "keyring",
    ],
    runtime_hooks=[str(backend / "scripts" / "yaz_runtime.py")],
)
modulos = PYZ(analise.pure)

# O Tauri espera o binário com o sufixo do alvo e lê a porta em stdout.
executavel = EXE(
    modulos,
    analise.scripts,
    analise.binaries,
    analise.datas,
    name=f"backend-{opcoes.target_triple}",
    console=True,
    upx=False,
)
