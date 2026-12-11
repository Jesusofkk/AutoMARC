"""Contratos HTTP com fontes de catálogo simuladas e SQLite real."""

from __future__ import annotations

import json
from io import BytesIO
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
import uvicorn
from fastapi.testclient import TestClient
from pymarc import Field, MARCReader, Record, parse_xml_to_array  # type: ignore[import-untyped]

from app.api.main import create_app, main
from app.sources import BookMetadataQuery, SourceCandidate

TOKEN = "credencial-efemera-dos-testes"
ORIGIN = "https://tauri.localhost"
HEADERS = {"Origin": ORIGIN, "X-Local-Token": TOKEN}


def _record(title: str, isbn: str = "9780306406157", *, summary: str | None = None) -> Record:
    record = Record()
    record.add_field(
        Field(tag="020", indicators=[" ", " "], subfields=["a", isbn]),
        Field(tag="245", indicators=["1", "0"], subfields=["a", title]),
    )
    if summary is not None:
        record.add_field(Field(tag="520", indicators=[" ", " "], subfields=["a", summary]))
    return record


def _source(source_id: str, rank: int, candidates: list[SourceCandidate]) -> Mock:
    source = Mock()
    source.source_id = source_id
    source.display_name = source_id
    source.authority_rank = rank
    source.protocol = "sru" if source_id == "loc_sru" else "rest"
    source.search_by_isbn = AsyncMock(return_value=candidates)
    source.search_by_metadata = AsyncMock(return_value=candidates)
    return source


@pytest.fixture
def client(tmp_path: Path):
    app = create_app(local_token=TOKEN, db_path=tmp_path / "catalogo.sqlite3", sources=[])
    with TestClient(app, headers=HEADERS) as test_client:
        yield test_client


def test_health_exige_origem_tauri_e_token(tmp_path: Path) -> None:
    app = create_app(local_token=TOKEN, db_path=tmp_path / "catalogo.sqlite3", sources=[])
    with TestClient(app) as test_client:
        assert test_client.get("/health").status_code == 403
        assert test_client.get("/health", headers={"Origin": ORIGIN}).status_code == 401
        assert test_client.get("/health", headers={**HEADERS, "X-Local-Token": "incorreto"}).status_code == 401
        assert test_client.get("/health", headers={**HEADERS, "Origin": "https://tauri.localhost.evil.test"}).status_code == 403
        assert test_client.get("/health", headers={**HEADERS, "Origin": "http://localhost:1420"}).status_code == 403
        duplicate_token = [*HEADERS.items(), ("X-Local-Token", TOKEN)]
        assert test_client.get("/health", headers=duplicate_token).status_code == 401

        result = test_client.get("/health", headers=HEADERS)
    assert result.status_code == 200
    assert result.headers["Access-Control-Allow-Origin"] == ORIGIN
    assert result.json()["status"] == "ok"
    assert result.json()["version"]
    assert set(result.json()["modules"]) == {"yaz_client", "onnx", "vlm"}


def test_preflight_e_origem_de_desenvolvimento_explicita(tmp_path: Path) -> None:
    app = create_app(local_token=TOKEN, db_path=tmp_path / "db", sources=[], allow_dev_origin=True)
    origin = "http://localhost:1420"
    headers = {
        "Origin": origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type, x-local-token",
    }
    with TestClient(app) as test_client:
        result = test_client.options("/batch/items", headers=headers)
        assert result.status_code == 200
        assert result.headers["Access-Control-Allow-Origin"] == origin
        assert "x-local-token" in result.headers["Access-Control-Allow-Headers"].lower()
        assert test_client.options("/batch/items", headers={**headers, "Origin": "http://localhost:1421"}).status_code == 400
        assert test_client.post("/batch/items", headers={"Origin": origin}).status_code == 401


def test_consulta_por_isbn_mescla_fontes_e_capa_da_mesma_edicao(tmp_path: Path) -> None:
    cover = "https://example.org/capa.jpg"
    loc = _source("loc_sru", 100, [SourceCandidate("loc_sru", _record("Edição consultada"))])
    other = _source("openlibrary", 20, [
        SourceCandidate("openlibrary", _record("Outra edição", "9780140328721"), f"{cover}?outra"),
        SourceCandidate("openlibrary", _record("Edição consultada", "0306406152", summary="Sinopse"), cover),
    ])
    excluded = _source("google_books", 30, [])
    app = create_app(local_token=TOKEN, db_path=tmp_path / "db", sources=[loc, other, excluded])

    with TestClient(app, headers=HEADERS) as test_client:
        result = test_client.get(
            "/catalog/lookup",
            params=[("isbn", "0-306-40615-2"), ("sources[]", "loc_sru"), ("sources", "openlibrary")],
        )

    assert result.status_code == 200
    loc.search_by_isbn.assert_awaited_once_with("9780306406157", "0306406152")
    other.search_by_isbn.assert_awaited_once_with("9780306406157", "0306406152")
    excluded.search_by_isbn.assert_not_awaited()
    payload = result.json()
    assert "Edição consultada" in payload["merged_record_mrk"]
    assert "Sinopse" in payload["merged_record_mrk"]
    assert payload["cover_url"] == cover
    assert len(payload["raw_candidates"]) == 3
    assert {"tag": "245", "source_id": "loc_sru", "is_merged": False, "alternatives": []} in payload[
        "marc_fields_with_provenance"
    ]
    assert {"tag": "520", "source_id": "openlibrary", "is_merged": True, "alternatives": []} in payload[
        "marc_fields_with_provenance"
    ]


def test_consulta_por_metadados_e_erros_de_busca(tmp_path: Path) -> None:
    source = _source("openlibrary", 20, [SourceCandidate("openlibrary", _record("Título"))])
    app = create_app(local_token=TOKEN, db_path=tmp_path / "db", sources=[source])
    with TestClient(app, headers=HEADERS) as test_client:
        assert test_client.get("/catalog/lookup", params={"title": "Título"}).status_code == 422
        assert test_client.get("/catalog/lookup", params={"isbn": "9780306406150"}).status_code == 422
        assert test_client.get("/catalog/lookup", params={"isbn": "9780306406157", "sources": "desconhecida"}).status_code == 422

        result = test_client.get("/catalog/lookup", params={"title": " Título ", "author": " Autora "})
        assert result.status_code == 200
        assert "Título" in result.json()["merged_record_mrk"]
        source.search_by_metadata.assert_awaited_once_with(BookMetadataQuery("Título", "Autora"))

        source.search_by_isbn.return_value = []
        assert test_client.get("/catalog/lookup", params={"isbn": "9780306406157"}).status_code == 404


def _add_book(client: TestClient, title: str) -> dict:
    result = client.post(
        "/batch/items",
        json={"record_json": _record(title).as_dict(), "isbn": "", "title": title, "source_summary": "Fonte local"},
    )
    assert result.status_code == 201
    return result.json()


def test_lote_lista_exporta_todos_os_formatos_e_remove(client: TestClient) -> None:
    assert client.get("/batch/items").json() == []
    first = _add_book(client, "Primeiro catálogo")
    second = _add_book(client, "Segundo catálogo")
    assert (first["batch_count"], second["batch_count"]) == (1, 2)

    listed = client.get("/batch/items").json()
    assert [item["id"] for item in listed] == [first["item_id"], second["item_id"]]
    assert listed[0]["source_summary"] == "Fonte local"
    assert listed[0]["isbn"] is None
    assert client.get("/batch/items", params={"session_id": listed[0]["session_id"]}).json() == listed
    assert client.get("/batch/items", params={"session_id": "ausente"}).status_code == 404

    identifiers = [second["item_id"], first["item_id"]]
    for fmt, media_type in {"mrc": "application/marc", "xml": "application/marcxml+xml", "mrk": "text/plain"}.items():
        response = client.post("/batch/export", json={"format": fmt, "item_ids": identifiers})
        assert response.status_code == 200
        assert response.headers["Content-Type"].split(";")[0] == media_type
        assert response.headers["Content-Disposition"] == f'attachment; filename="registros.{fmt}"'
        if fmt == "mrk":
            assert response.text.index("Segundo catálogo") < response.text.index("Primeiro catálogo")
        else:
            data = BytesIO(response.content)
            records = list(MARCReader(data)) if fmt == "mrc" else parse_xml_to_array(data)
            assert [record["245"]["a"] for record in records] == ["Segundo catálogo", "Primeiro catálogo"]
            assert all(str(record.leader)[9] == "a" for record in records)

    assert client.delete(f"/batch/items/{second['item_id']}").json() == {"ok": True}
    assert client.delete(f"/batch/items/{second['item_id']}").status_code == 404
    assert client.post("/batch/export", json={"format": "mrc", "item_ids": identifiers}).status_code == 404
    assert client.post("/batch/export", json={"format": "mrc", "item_ids": []}).status_code == 422
    assert len(client.get("/batch/items").json()) == 1


def test_registro_invalido_nao_entra_no_lote(client: TestClient) -> None:
    metadata = {"isbn": "", "title": "Título", "source_summary": "Fonte local"}
    invalid_records = [
        {},
        _record("Quebra\x1eMARC").as_dict(),
        _record("Quebra\x00XML").as_dict(),
        _record("a" * 10_000).as_dict(),
    ]
    for payload in invalid_records:
        response = client.post("/batch/items", json={**metadata, "record_json": payload})
        assert response.status_code == 422
        assert response.json()["detail"] == "Representação MARC JSON inválida."
    assert client.get("/batch/items").json() == []


def test_reabre_lote_persistente(tmp_path: Path) -> None:
    db_path = tmp_path / "catalogo.sqlite3"
    with TestClient(create_app(local_token=TOKEN, db_path=db_path, sources=[]), headers=HEADERS) as client:
        inserted = _add_book(client, "Lote persistente")
    with TestClient(create_app(local_token=TOKEN, db_path=db_path, sources=[]), headers=HEADERS) as client:
        assert client.get("/batch/items").json()[0]["id"] == inserted["item_id"]


def test_sidecar_reserva_porta_ipv4_efemera(monkeypatch, capsys) -> None:
    monkeypatch.setenv("MARC_SCANNER_LOCAL_TOKEN", TOKEN)
    ports = []

    def run(server, *, sockets) -> None:
        (listener,) = sockets
        host, port = listener.getsockname()
        assert server.config.host == host == "127.0.0.1"
        assert server.config.port == port > 0
        assert not server.config.proxy_headers
        ports.append(port)

    monkeypatch.setattr(uvicorn.Server, "run", run)
    main()
    assert json.loads(capsys.readouterr().out) == {"port": ports[0]}
