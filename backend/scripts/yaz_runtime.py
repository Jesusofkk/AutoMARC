"""Disponibiliza o YAZ extraído pelo PyInstaller à API local."""

import os
import sys
from pathlib import Path

# O cliente e suas bibliotecas ficam juntos no diretório temporário do executável.
diretorio_extraido = getattr(sys, "_MEIPASS", None)
if diretorio_extraido is not None:
    diretorio_yaz = str(Path(diretorio_extraido) / "yaz")
    caminho = os.environ.get("PATH")
    os.environ["PATH"] = os.pathsep.join((diretorio_yaz, caminho)) if caminho else diretorio_yaz
