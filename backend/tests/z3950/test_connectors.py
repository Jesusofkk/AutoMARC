"""Consultas dos conectores com o subprocesso yaz-client simulado."""

import asyncio
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from app.api.main import create_app
from app.sources import BookMetadataQuery, CatalogSources
from app.sources.z3950 import (
    BibliotecaNacionalSource,
    PergamumSource,
    USPDedalusSource,
    YazError,
    YazSubprocess,
    Z3950Source,
    Z3950Target,
)

from .test_adapter import ALVO, FIXTURES, ISBN10, ISBN13


def _processo(
    pasta: Path,
    *,
    hits: int = 0,
    dados: bytes = b"",
    saida_final: bytes = b"",
    codigo: int = 0,
) -> Mock:
    stdout = asyncio.StreamReader()
    stdout.feed_data(f"Search was a success.\r\r\nNumber of hits: {hits}, setno 1\r\r\n".encode())
    stdout.feed_eof()
    processo = Mock(stdout=stdout, returncode=None)

    async def comunicar(comandos: bytes | None = None) -> tuple[bytes, None]:
        if dados:
            (pasta / "registros.mrc").write_bytes(dados)
        processo.returncode = codigo
        return saida_final, None

    processo.communicate = AsyncMock(side_effect=comunicar)
    return processo


@pytest.mark.parametrize(
    ("conector", "source_id"),
    [
        (BibliotecaNacionalSource, "bn_br"),
        (USPDedalusSource, "usp_dedalus"),
        (PergamumSource, "pergamum"),
    ],
)
async def test_conectores_usam_host_porta_base_e_consultas_bib1(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    conector: type[Z3950Source],
    source_id: str,
) -> None:
    dados = (FIXTURES / "ufsc_marc8.mrc").read_bytes()
    consultas: list[tuple[str, Path, Mock]] = []
    executavel = tmp_path / "Pacote MARC" / "yaz-client.exe"
    alvo = Z3950Target("acervo.example", 2210, "livros", query_charset="ISO-8859-1")

    async def iniciar(*args: str, cwd: Path, **opcoes: object) -> Mock:
        assert args == (
            str(executavel), "-f", "consulta.yaz", "-m", "registros.mrc", "-k", "1024", "-t", "UTF-8"
        )
        assert opcoes == {
            "stdin": asyncio.subprocess.PIPE,
            "stdout": asyncio.subprocess.PIPE,
            "stderr": asyncio.subprocess.DEVNULL,
            "creationflags": subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        }
        processo = _processo(cwd, hits=1, dados=dados)
        consultas.append(((cwd / "consulta.yaz").read_text(encoding="utf-8"), cwd, processo))
        return processo

    monkeypatch.setattr(asyncio, "create_subprocess_exec", iniciar)
    fonte = conector(alvo, YazSubprocess(executavel))

    por_isbn = await fonte.search_by_isbn(ISBN13, ISBN10)
    por_metadados = await fonte.search_by_metadata(BookMetadataQuery("A lógica das provas", "Nicola"))

    assert fonte.protocol == "z3950"
    assert [item.source_id for item in por_isbn + por_metadados] == [source_id, source_id]
    assert all(item.record["245"]["a"] == "A lógica das provas em matéria criminal /"
               for item in por_isbn + por_metadados)
    esperado = (
        "open tcp:acervo.example:2210/livros\nformat usmarc\nelements F\n"
        "ssub 0\nlslb 1\nmspn 0\nquerycharset ISO-8859-1\n"
    )
    assert consultas[0][0] == esperado + 'find @or @attr 1=7 "9788574681375" @attr 1=7 "8574681377"\n'
    assert consultas[1][0] == esperado + 'find @and @attr 1=4 "A lógica das provas" @attr 1=1003 "Nicola"\n'
    for _, pasta, processo in consultas:
        processo.communicate.assert_awaited_once_with(b"show 1+1\nquit\n")
        assert not pasta.exists()


def test_pergamum_oferece_base_publica_da_ufsc() -> None:
    assert PergamumSource().target.address == "tcp:z3950.ufsc.br:210/Default"


@pytest.mark.parametrize(
    ("host", "porta", "base"),
    [("biblioteca\nquit", 210, "catalogo"), ("http://host", 210, "catalogo"),
     ("host", 0, "catalogo"), ("host", 65536, "catalogo"), ("host", 210, "base\nfind")],
)
def test_alvo_recusa_endereco_invalido(host: str, porta: int, base: str) -> None:
    with pytest.raises(ValueError, match="Z39.50"):
        Z3950Target(host, porta, base)


@pytest.mark.parametrize(("hits", "comandos"), [(0, b"quit\n"), (200, b"show 1+3\nquit\n")])
async def test_apresenta_apenas_registros_dentro_do_limite(
    monkeypatch: pytest.MonkeyPatch, hits: int, comandos: bytes
) -> None:
    dados = (FIXTURES / "ufsc_marc8.mrc").read_bytes() * 3 if hits else b""
    processos: list[Mock] = []

    async def iniciar(*args: str, cwd: Path, **opcoes: object) -> Mock:
        processo = _processo(cwd, hits=hits, dados=dados)
        processos.append(processo)
        return processo

    monkeypatch.setattr(asyncio, "create_subprocess_exec", iniciar)
    assert await YazSubprocess().search(ALVO, '@attr 1=4 "Livro"', max_records=3) == dados
    processos[0].communicate.assert_awaited_once_with(comandos)


@pytest.mark.parametrize(
    ("saida", "codigo"),
    [(b"Diagnostic message(s) from database:\r\r\n", 0), (b"", 1)],
)
async def test_sinaliza_falha_de_apresentacao_ou_saida_do_yaz(
    monkeypatch: pytest.MonkeyPatch, saida: bytes, codigo: int
) -> None:
    async def iniciar(*args: str, cwd: Path, **opcoes: object) -> Mock:
        return _processo(cwd, hits=1, saida_final=saida, codigo=codigo)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", iniciar)
    with pytest.raises(YazError, match="recuperar"):
        await YazSubprocess().search(ALVO, '@attr 1=4 "Livro"', max_records=1)


async def test_quantidade_de_hits_sem_confirmacao_e_falha(monkeypatch: pytest.MonkeyPatch) -> None:
    async def iniciar(*args: str, cwd: Path, **opcoes: object) -> Mock:
        processo = _processo(cwd)
        stdout = asyncio.StreamReader()
        stdout.feed_data(b"Search was a bloomin' failure.\nNumber of hits: 0, setno 1\n")
        stdout.feed_eof()
        processo.stdout = stdout
        return processo

    monkeypatch.setattr(asyncio, "create_subprocess_exec", iniciar)
    with pytest.raises(YazError, match="não confirmou"):
        await YazSubprocess().search(ALVO, '@attr 1=4 "Livro"', max_records=1)


@pytest.mark.parametrize("timeout_catalogo", [False, True])
async def test_timeout_encerra_subprocesso_e_remove_diretorio(
    monkeypatch: pytest.MonkeyPatch, timeout_catalogo: bool
) -> None:
    pastas: list[Path] = []
    processo = Mock(returncode=None)
    processo.communicate = AsyncMock(return_value=(b"", None))

    async def iniciar(*args: str, cwd: Path, **opcoes: object) -> Mock:
        pastas.append(cwd)
        processo.stdout = asyncio.StreamReader()
        return processo

    monkeypatch.setattr(asyncio, "create_subprocess_exec", iniciar)
    transporte = YazSubprocess(timeout=8 if timeout_catalogo else 0.01)
    if timeout_catalogo:
        fonte = BibliotecaNacionalSource(ALVO, transporte)
        catalogo = CatalogSources([fonte], z3950_timeout=0.01)
        assert await catalogo.search_by_isbn(ISBN13, ISBN10) == []
    else:
        with pytest.raises(TimeoutError, match="Tempo limite"):
            await transporte.search(ALVO, '@attr 1=4 "Livro"', max_records=1)

    processo.kill.assert_called_once_with()
    processo.communicate.assert_awaited_once_with()
    assert len(pastas) == 1
    assert not pastas[0].exists()


async def test_circuito_catalogo_suspende_fonte_que_falha_e_aceita_recuperacao(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    agora = 0.0
    chamadas = 0
    dados = (FIXTURES / "ufsc_marc8.mrc").read_bytes()

    async def iniciar(*args: str, cwd: Path, **opcoes: object) -> Mock:
        nonlocal chamadas
        chamadas += 1
        if chamadas <= 2:
            raise FileNotFoundError
        return _processo(cwd, hits=1, dados=dados)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", iniciar)
    monkeypatch.setattr("app.sources.protocol.monotonic", lambda: agora)
    fonte = BibliotecaNacionalSource(ALVO)
    catalogo = CatalogSources([fonte], failure_threshold=2, cooldown=10)
    assert await catalogo.search_by_isbn(ISBN13, ISBN10) == []
    assert await catalogo.search_by_isbn(ISBN13, ISBN10) == []
    assert await catalogo.search_by_isbn(ISBN13, ISBN10) == []
    assert chamadas == 2

    agora = 10
    assert len(await catalogo.search_by_isbn(ISBN13, ISBN10)) == 1
    assert len(await catalogo.search_by_isbn(ISBN13, ISBN10)) == 1
    assert chamadas == 4


def test_catalog_lookup_aceita_conector_configurado_em_sources(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    dados = (FIXTURES / "ufsc_marc8.mrc").read_bytes()
    chamadas: list[str] = []

    async def iniciar(*args: str, cwd: Path, **opcoes: object) -> Mock:
        chamadas.append((cwd / "consulta.yaz").read_text(encoding="utf-8"))
        return _processo(cwd, hits=1, dados=dados)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", iniciar)
    token = "credencial-efemera-de-teste"
    app = create_app(
        local_token=token,
        db_path=tmp_path / "catalogo.sqlite3",
        sources=[BibliotecaNacionalSource(ALVO), PergamumSource()],
    )
    with TestClient(app) as cliente:
        resposta = cliente.get(
            "/catalog/lookup",
            params={"isbn": ISBN13, "sources[]": "bn_br"},
            headers={"Origin": "https://tauri.localhost", "X-Local-Token": token},
        )

    assert resposta.status_code == 200
    resultado = resposta.json()
    assert "A lógica das provas em matéria criminal" in resultado["merged_record_mrk"]
    assert [item["source_id"] for item in resultado["raw_candidates"]] == ["bn_br"]
    assert len(chamadas) == 1
    assert "open tcp:biblioteca.example:210/catalogo" in chamadas[0]
