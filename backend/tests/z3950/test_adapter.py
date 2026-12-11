"""Conversão, consultas PQF e compatibilidade do adaptador com CatalogSource."""

import os
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from pymarc import Field, Record  # type: ignore[import-untyped]

from app.marc.encoding import decode_record, detect_encoding
from app.sources import BookMetadataQuery, CatalogSource
from app.sources.z3950 import BibliotecaNacionalSource, YazSubprocess, Z3950Target

FIXTURES = Path(__file__).parent / "fixtures"
ALVO = Z3950Target("biblioteca.example", 210, "catalogo")
ISBN13 = "9788574681375"
ISBN10 = "8574681377"


async def test_normaliza_dump_com_dois_registros_em_codificacoes_legadas() -> None:
    casos = [
        ("ufsc_marc8.mrc", "marc-8", "4474", "A lógica das provas em matéria criminal /"),
        ("ufsc_latin1.mrc", "iso-8859-1", "22484", "Introdução à administração /"),
    ]
    dados = []
    for arquivo, encoding, _, _ in casos:
        registro = (FIXTURES / arquivo).read_bytes()
        deteccao = detect_encoding(registro)
        assert deteccao.leader_position_9 == " "
        assert deteccao.encoding == encoding
        dados.append(registro)

    transporte = Mock(spec=YazSubprocess, search=AsyncMock(return_value=b"".join(dados)))
    fonte: CatalogSource = BibliotecaNacionalSource(ALVO, transporte)
    candidatos = await fonte.search_by_isbn(ISBN13, ISBN10)

    assert len(candidatos) == len(casos)
    for candidato, (_, _, numero, titulo) in zip(candidatos, casos, strict=True):
        assert candidato.source_id == "bn_br"
        assert candidato.record["001"].data == numero
        assert candidato.record["245"]["a"] == titulo
        utf8 = candidato.record.as_marc()
        assert utf8[9:10] == b"a"
        assert titulo.encode("utf-8") in utf8

    transporte.search.assert_awaited_once_with(
        ALVO, '@or @attr 1=7 "9788574681375" @attr 1=7 "8574681377"', max_records=10
    )


async def test_busca_por_isbn_dez_e_ignora_entrada_invalida() -> None:
    transporte = Mock(spec=YazSubprocess, search=AsyncMock(return_value=b""))
    fonte = BibliotecaNacionalSource(ALVO, transporte)

    assert await fonte.search_by_isbn("", "85-7468-137-7") == []
    assert await fonte.search_by_isbn("isbn inválido", None) == []
    transporte.search.assert_awaited_once_with(ALVO, '@attr 1=7 "8574681377"', max_records=10)


async def test_titulo_e_autor_escapam_aspas_barras_e_quebras_de_linha() -> None:
    transporte = Mock(spec=YazSubprocess, search=AsyncMock(return_value=b""))
    fonte = BibliotecaNacionalSource(ALVO, transporte)

    await fonte.search_by_metadata(BookMetadataQuery('  Constituição "comentada"\r\nquit', "Ana\\Silva"))
    await fonte.search_by_metadata(BookMetadataQuery("  Título sem autor  "))
    assert await fonte.search_by_metadata(BookMetadataQuery("\t\n", "Autor")) == []
    assert transporte.search.await_count == 2
    assert transporte.search.await_args_list[0].args == (
        ALVO, r'@and @attr 1=4 "Constituição \"comentada\" quit" @attr 1=1003 "Ana\\Silva"',
    )
    assert transporte.search.await_args_list[1].args == (ALVO, '@attr 1=4 "Título sem autor"')


async def test_configuracao_legada_respeita_registros_com_leader_utf8() -> None:
    dados = (FIXTURES / "ufsc_latin1.mrc").read_bytes()
    utf8 = decode_record((FIXTURES / "ufsc_marc8.mrc").read_bytes()).as_marc()
    transporte = Mock(spec=YazSubprocess, search=AsyncMock(return_value=dados + utf8))
    alvo = Z3950Target("biblioteca.example", 210, "catalogo", legacy_encoding="iso-8859-1")
    fonte = BibliotecaNacionalSource(alvo, transporte)

    candidatos = await fonte.search_by_metadata(BookMetadataQuery("Administração"))

    assert [item.record["245"]["a"] for item in candidatos] == [
        "Introdução à administração /", "A lógica das provas em matéria criminal /",
    ]


@pytest.mark.parametrize("dados", [b"invalido", b"00000", b"000300000", b"00800" + bytes(795)])
async def test_recusa_dump_iso2709_malformado(dados: bytes) -> None:
    transporte = Mock(spec=YazSubprocess, search=AsyncMock(return_value=dados))
    fonte = BibliotecaNacionalSource(ALVO, transporte)

    with pytest.raises(ValueError, match="ISO 2709"):
        await fonte.search_by_metadata(BookMetadataQuery("Administração"))


@pytest.mark.skipif(os.name != "nt", reason="A tradução de LF ocorre no YAZ para Windows.")
async def test_recupera_quebras_de_linha_inseridas_pelo_modo_texto_do_yaz() -> None:
    registro = Record(force_utf8=True)
    titulo = "Catálogo\r\nIlustrado"
    registro.add_field(Field(tag="245", indicators=["0", "0"], subfields=["a", titulo]))
    dados = registro.as_marc().replace(b"\n", b"\r\n")
    transporte = Mock(spec=YazSubprocess, search=AsyncMock(return_value=dados))
    fonte = BibliotecaNacionalSource(ALVO, transporte)

    candidato, = await fonte.search_by_isbn(ISBN13, None)

    assert candidato.record["245"]["a"] == titulo
