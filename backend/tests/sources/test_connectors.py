"""Contratos HTTP e conversão dos registros retornados pelas fontes."""

import httpx
import pytest
from pymarc import MARCReader

from app.sources import (
    BookMetadataQuery,
    CBLSource,
    GoogleBooksSource,
    LibraryOfCongressSource,
    OpenLibrarySource,
)

ISBN13 = "9780385504201"
ISBN10 = "0385504209"
ISBN_BR = "9788545702870"


async def test_open_library_mapeia_edicao_encontrada_com_isbn10() -> None:
    def responder(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "openlibrary.org"
        assert request.url.path == "/api/books"
        assert request.url.params["bibkeys"] == f"ISBN:{ISBN13},ISBN:{ISBN10}"
        assert request.url.params["jscmd"] == "data"
        return httpx.Response(
            200,
            json={
                f"ISBN:{ISBN10}": {
                    "key": "/books/OL123M",
                    "title": "A ação",
                    "subtitle": "Um romance",
                    "authors": [{"name": "Maria Souza"}, {"name": "José Silva"}],
                    "publishers": [{"name": "Editora"}],
                    "publish_places": [{"name": "São Paulo"}],
                    "publish_date": "outubro de 2020",
                    "number_of_pages": 230,
                    "subjects": [{"name": "Ficção"}],
                    "description": {"value": "Uma sinopse."},
                    "identifiers": {"isbn_13": [ISBN13]},
                    "cover": {
                        "medium": "https://covers.openlibrary.org/b/id/123-M.jpg"
                    },
                }
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        [candidate] = await OpenLibrarySource(client).search_by_isbn(ISBN13, ISBN10)

    assert candidate.source_id == "openlibrary"
    assert candidate.cover_url == "https://covers.openlibrary.org/b/id/123-M.jpg"
    record = next(MARCReader(candidate.record.as_marc(), to_unicode=True))
    assert record is not None
    assert str(record.leader)[9] == "a"
    assert record["001"].data == "/books/OL123M"
    assert len(record["008"].data) == 40
    assert record["008"].data[6:11] == "s2020"
    assert {field["a"] for field in record.get_fields("020")} == {ISBN10, ISBN13}
    assert record["100"]["a"] == "Maria Souza"
    assert record["245"].indicators == ["1", "0"]
    assert record["245"]["a"] == "A ação"
    assert record["245"]["b"] == "Um romance"
    assert record["264"].get_subfields("a", "b") == ["São Paulo", "Editora"]
    assert record["300"]["a"] == "230 p."
    assert record["520"]["a"] == "Uma sinopse."
    assert record["650"]["a"] == "Ficção"
    assert record["700"]["a"] == "José Silva"


async def test_open_library_busca_por_metadados_sem_misturar_isbns_da_obra() -> None:
    def responder(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/search.json"
        assert request.url.params["title"] == "O código Da Vinci"
        assert request.url.params["author"] == "Dan Brown"
        assert "editions.isbn" in request.url.params["fields"]
        return httpx.Response(
            200,
            json={
                "docs": [
                    None,
                    {},
                    {
                        "title": "The Da Vinci Code",
                        "author_name": ["Dan Brown"],
                        "description": "Uma sinopse.",
                        "isbn": [ISBN10],
                        "editions": {
                            "docs": [
                                {
                                    "title": "O código Da Vinci",
                                    "language": ["por"],
                                    "cover_i": 42,
                                    "publish_year": [2004],
                                    "publisher": ["Sextante"],
                                }
                            ]
                        },
                    },
                ]
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        [candidate] = await OpenLibrarySource(client).search_by_metadata(
            BookMetadataQuery("O código Da Vinci", "Dan Brown")
        )

    assert candidate.record["245"]["a"] == "O código Da Vinci"
    assert candidate.record["264"]["b"] == "Sextante"
    assert candidate.record["520"]["a"] == "Uma sinopse."
    assert candidate.record["008"].data[35:38] == "por"
    assert candidate.record.get_fields("020") == []
    assert candidate.cover_url == "https://covers.openlibrary.org/b/id/42-M.jpg"


async def test_google_books_filtra_isbn_e_recua_para_isbn10() -> None:
    buscas = []

    def responder(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "www.googleapis.com"
        assert request.url.path == "/books/v1/volumes"
        assert request.url.params["key"] == "chave-de-teste"
        buscas.append(request.url.params["q"])
        if buscas[-1] == f"isbn:{ISBN13}":
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "volumeInfo": {
                                "title": "Outro livro",
                                "industryIdentifiers": [
                                    {"type": "ISBN_13", "identifier": ISBN_BR}
                                ],
                            }
                        }
                    ]
                },
            )
        return httpx.Response(
            200,
            json={
                "items": [
                    {
                        "id": "volume",
                        "volumeInfo": {
                            "title": "O código Da Vinci",
                            "authors": ["Dan Brown"],
                            "industryIdentifiers": [
                                {"type": "ISBN_10", "identifier": "0-385-50420-9"}
                            ],
                            "publishedDate": "2003-03-18",
                            "pageCount": 454,
                            "language": "pt-BR",
                            "categories": ["Ficção"],
                            "description": "Uma sinopse.",
                            "imageLinks": {
                                "thumbnail": "https://books.google.com/capa"
                            },
                        },
                    }
                ]
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        [candidate] = await GoogleBooksSource(
            client, api_key="chave-de-teste"
        ).search_by_isbn(ISBN13, ISBN10)

    assert buscas == [f"isbn:{ISBN13}", f"isbn:{ISBN10}"]
    assert candidate.source_id == "google_books"
    assert candidate.record["020"]["a"] == ISBN10
    assert candidate.record["100"]["a"] == "Dan Brown"
    assert candidate.record["264"]["c"] == "2003-03-18"
    assert candidate.record["300"]["a"] == "454 p."
    assert candidate.record["008"].data[35:38] == "por"
    assert candidate.record["520"]["a"] == "Uma sinopse."
    assert candidate.cover_url == "https://books.google.com/capa"


async def test_google_books_busca_metadados_sem_resultado() -> None:
    def responder(request: httpx.Request) -> httpx.Response:
        assert (
            request.url.params["q"]
            == 'intitle:"O código Da Vinci" inauthor:"Dan Brown"'
        )
        return httpx.Response(200, json={"totalItems": 0})

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        assert (
            await GoogleBooksSource(client).search_by_metadata(
                BookMetadataQuery("O código Da Vinci", "Dan Brown")
            )
            == []
        )


async def test_brasilapi_mapeia_resposta_cbl_e_preserva_erros_http() -> None:
    def responder(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "brasilapi.com.br"
        assert request.url.params["providers"] == "cbl,mercado-editorial"
        if request.url.path == f"/api/isbn/v1/{ISBN_BR}":
            return httpx.Response(
                200,
                json={
                    "isbn": ISBN_BR,
                    "title": "Akira",
                    "authors": ["Katsuhiro Otomo"],
                    "publisher": "Japorama",
                    "location": "São Paulo, SP",
                    "year": 2017,
                    "page_count": 364,
                    "subjects": ["Mangá"],
                    "synopsis": "Uma sinopse.",
                    "cover_url": "https://exemplo.org/akira.jpg",
                    "provider": "cbl",
                },
            )
        return httpx.Response(503)

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        source = CBLSource(client)
        [candidate] = await source.search_by_isbn(ISBN_BR, None)
        with pytest.raises(httpx.HTTPStatusError):
            await source.search_by_isbn("9788545703679", None)

    assert candidate.source_id == "cbl"
    assert candidate.record["020"]["a"] == ISBN_BR
    assert candidate.record["245"]["a"] == "Akira"
    assert candidate.record["264"].get_subfields("a", "b", "c") == [
        "São Paulo, SP",
        "Japorama",
        "2017",
    ]
    assert candidate.record["300"]["a"] == "364 p."
    assert candidate.record["520"]["a"] == "Uma sinopse."
    assert candidate.record["650"]["a"] == "Mangá"
    assert candidate.cover_url == "https://exemplo.org/akira.jpg"


async def test_cbl_pula_isbn_estrangeiro_sem_consultar_a_brasilapi() -> None:
    def responder(request: httpx.Request) -> httpx.Response:
        pytest.fail(f"Requisição inesperada à BrasilAPI: {request.url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        assert await CBLSource(client).search_by_isbn(ISBN13, ISBN10) == []


async def test_cbl_busca_metadados_so_confirma_tres_isbns_brasileiros_na_brasilapi() -> (
    None
):
    consultas = []
    isbns = [ISBN_BR, "9788545703679", "9788545707226", "9788545712374"]

    def responder(request: httpx.Request) -> httpx.Response:
        if request.url.host == "openlibrary.org":
            assert request.url.params["title"] == "Akira"
            assert request.url.params["author"] == "Katsuhiro Otomo"
            assert request.url.params["q"] == "language:por"
            return httpx.Response(
                200,
                json={
                    "docs": [
                        {"title": "Akira", "editions": {"docs": [{"isbn": [isbn]}]}}
                        for isbn in [ISBN13, "8545702876", *isbns]
                    ]
                },
            )
        isbn = request.url.path.rsplit("/", maxsplit=1)[-1]
        consultas.append(isbn)
        return httpx.Response(200, json={"isbn": isbn, "title": "Título da CBL"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        candidatos = await CBLSource(client).search_by_metadata(
            BookMetadataQuery("Akira", "Katsuhiro Otomo")
        )

    assert sorted(consultas) == sorted(isbns[:3])
    assert len(candidatos) == 3
    assert all(
        item.source_id == "cbl" and item.record["245"]["a"] == "Título da CBL"
        for item in candidatos
    )


async def test_cbl_busca_metadados_sem_edicao_candidata() -> None:
    def responder(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "openlibrary.org"
        return httpx.Response(200, json={"docs": [{"title": "Akira"}]})

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        assert (
            await CBLSource(client).search_by_metadata(BookMetadataQuery("Akira")) == []
        )


_MARCXML = """<?xml version="1.0" encoding="UTF-8"?>
<zs:searchRetrieveResponse xmlns:zs="http://www.loc.gov/zing/srw/">
  <zs:numberOfRecords>1</zs:numberOfRecords><zs:records><zs:record><zs:recordData>
    <record xmlns="http://www.loc.gov/MARC21/slim">
      <leader>02191cam  2200493 a 4500</leader>
      <controlfield tag="001">12981204</controlfield>
      <controlfield tag="003">DLC</controlfield>
      <controlfield tag="005">20250606194919.3</controlfield>
      <controlfield tag="008">021025s2003    nyu           000 1 por  </controlfield>
      <datafield tag="020" ind1=" " ind2=" "><subfield code="a">0-385-50420-9 (brochura)</subfield></datafield>
      <datafield tag="245" ind1="1" ind2="2">
        <subfield code="a">O código Da Vinci :</subfield><subfield code="b">um romance</subfield>
      </datafield>
      <datafield tag="650" ind1=" " ind2="0">
        <subfield code="a">Sociedades secretas</subfield><subfield code="x">Ficção</subfield>
      </datafield>
    </record>
  </zs:recordData></zs:record></zs:records>
</zs:searchRetrieveResponse>"""


async def test_loc_sru_preserva_subcampos_indicadores_e_controles_marcxml() -> None:
    def responder(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "lx2.loc.gov"
        assert request.url.path == "/sru/lcdb"
        assert request.url.params["operation"] == "searchRetrieve"
        assert request.url.params["recordSchema"] == "marcxml"
        assert (
            request.url.params["query"]
            == f'bath.isbn = "{ISBN13}" or bath.isbn = "{ISBN10}"'
        )
        return httpx.Response(200, text=_MARCXML)

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        [candidate] = await LibraryOfCongressSource(client).search_by_isbn(
            ISBN13, ISBN10
        )

    assert candidate.source_id == "loc_sru"
    assert str(candidate.record.leader)[9] == "a"
    assert candidate.record["001"].data == "12981204"
    assert candidate.record["003"].data == "DLC"
    assert candidate.record["005"].data == "20250606194919.3"
    assert candidate.record["008"].data[35:38] == "por"
    assert candidate.record["245"].indicators == ["1", "2"]
    assert candidate.record["245"].get_subfields("a", "b") == [
        "O código Da Vinci :",
        "um romance",
    ]
    assert candidate.record["650"]["x"] == "Ficção"


async def test_loc_sru_escapa_consulta_e_rejeita_dtd() -> None:
    def responder(request: httpx.Request) -> httpx.Response:
        assert (
            request.url.params["query"]
            == 'dc.title = "Código \\"Da Vinci\\"" and dc.author = "Dan Brown"'
        )
        corpo = _MARCXML.replace(
            "<zs:searchRetrieveResponse",
            "<!DOCTYPE envelope><zs:searchRetrieveResponse",
            1,
        )
        return httpx.Response(200, text=corpo)

    async with httpx.AsyncClient(transport=httpx.MockTransport(responder)) as client:
        with pytest.raises(ValueError, match="declaração XML"):
            await LibraryOfCongressSource(client).search_by_metadata(
                BookMetadataQuery('Código "Da Vinci"', "Dan Brown")
            )
