"""Executa o cliente YAZ e coleta os registros ISO 2709 da consulta."""

from __future__ import annotations

import asyncio
import os
import re
import subprocess
import sys
from contextlib import suppress
from dataclasses import dataclass
from ipaddress import IPv6Address
from math import isfinite
from pathlib import Path
from tempfile import TemporaryDirectory

from app.marc.encoding import LegacyEncoding

_HITS = re.compile(rb"^Number of hits: ([0-9]+)(?:, setno [0-9]+)?$")
_DIAGNOSTIC = b"Diagnostic message(s) from database:"


class YazError(RuntimeError):
    """Falha ao executar o YAZ ou completar a consulta."""


@dataclass(frozen=True, slots=True)
class Z3950Target:
    """Configura o endereço e as codificações de uma base Z39.50."""

    host: str
    port: int
    database: str
    legacy_encoding: LegacyEncoding | None = None
    query_charset: str = "UTF-8"

    def __post_init__(self) -> None:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", self.host):
            try:
                IPv6Address(self.host)
            except ValueError as exc:
                raise ValueError("Host Z39.50 inválido.") from exc
            if "%" in self.host:
                raise ValueError("Informe um IPv6 Z39.50 sem identificador de zona.")
        if not 1 <= self.port <= 65535:
            raise ValueError("Porta Z39.50 inválida.")
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+", self.database):
            raise ValueError("Nome da base Z39.50 inválido.")
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", self.query_charset):
            raise ValueError("Conjunto de caracteres da consulta Z39.50 inválido.")

    @property
    def address(self) -> str:
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"tcp:{host}:{self.port}/{self.database}"


class YazSubprocess:
    """Usa o executável do pacote ou do PATH, com até oito segundos por consulta."""

    def __init__(self, executable: str | Path = "yaz-client", *, timeout: float = 8.0) -> None:
        if not isfinite(timeout) or timeout <= 0:
            raise ValueError("O tempo limite do YAZ deve ser positivo e finito.")
        self.executable = str(executable)
        if not self.executable:
            raise ValueError("Informe o caminho do executável yaz-client.")
        if os.path.dirname(self.executable) or isinstance(executable, Path):
            self.executable = str(Path(self.executable).resolve())
        self.timeout = timeout

    async def search(self, target: Z3950Target, pqf: str, *, max_records: int) -> bytes:
        if not pqf or any(ord(char) < 32 or ord(char) == 127 for char in pqf):
            raise ValueError("Consulta PQF vazia ou com caracteres de controle.")
        if len(pqf.encode("utf-8")) > 8192:
            raise ValueError("Consulta PQF excede o tamanho permitido.")
        if not 1 <= max_records <= 100:
            raise ValueError("O limite da consulta Z39.50 deve estar entre 1 e 100.")
        commands = (
            f"open {target.address}\n"
            "format usmarc\n"
            "elements F\n"
            "ssub 0\n"
            "lslb 1\n"
            "mspn 0\n"
            f"querycharset {target.query_charset}\n"
            f"find {pqf}\n"
        )
        with TemporaryDirectory(prefix="marc-z3950-") as temp:
            directory = Path(temp)
            (directory / "consulta.yaz").write_bytes(commands.encode("utf-8"))
            try:
                async with asyncio.timeout(self.timeout):
                    hits = await self._run(directory, max_records)
            except TimeoutError as exc:
                raise TimeoutError("Tempo limite da consulta Z39.50 excedido.") from exc
            if not hits:
                return b""
            try:
                with (directory / "registros.mrc").open("rb") as dump:
                    # ISO 2709 tem cinco dígitos de comprimento. No Windows, o YAZ
                    # pode acrescentar um CR antes de cada LF ao gravar o arquivo.
                    max_size = min(hits, max_records) * (199_998 if os.name == "nt" else 99_999)
                    data = dump.read(max_size + 1)
            except OSError as exc:
                raise YazError("Falha ao ler os registros retornados pelo YAZ.") from exc
            if not data or len(data) > max_size:
                raise YazError("O YAZ retornou um arquivo de registros vazio ou grande demais.")
            return data

    async def _run(self, directory: Path, max_records: int) -> int:
        try:
            process = await asyncio.create_subprocess_exec(
                self.executable,
                "-f", "consulta.yaz",
                "-m", "registros.mrc",
                "-k", "1024",
                "-t", "UTF-8",
                cwd=directory,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
            )
        except OSError as exc:
            raise YazError("Não foi possível iniciar o yaz-client.") from exc

        try:
            assert process.stdout is not None
            hits = await _read_hits(process.stdout)
            # O servidor pode rejeitar um intervalo que supere o tamanho do conjunto.
            commands = f"show 1+{min(hits, max_records)}\nquit\n" if hits else "quit\n"
            output, _ = await process.communicate(commands.encode("ascii"))
            if process.returncode != 0 or _DIAGNOSTIC in output.splitlines():
                raise YazError("O YAZ não conseguiu recuperar os registros da consulta.")
            return hits
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.communicate()


async def _read_hits(stdout: asyncio.StreamReader) -> int:
    successful = False
    while line := await stdout.readline():
        line = line.strip()
        if line == b"Search was a success.":
            successful = True
        elif match := _HITS.fullmatch(line):
            if successful:
                return int(match[1])
            break
    raise YazError("O servidor Z39.50 não confirmou a execução da busca.")
