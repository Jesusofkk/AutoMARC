"""Fontes bibliográficas disponíveis no sidecar."""

from .cbl import CBLSource
from .googlebooks import GoogleBooksSource
from .loc_sru import LibraryOfCongressSource
from .openlibrary import OpenLibrarySource
from .protocol import BookMetadataQuery, CatalogSource, CatalogSources, SourceCandidate

__all__ = [
    "BookMetadataQuery",
    "CBLSource",
    "CatalogSource",
    "CatalogSources",
    "GoogleBooksSource",
    "LibraryOfCongressSource",
    "OpenLibrarySource",
    "SourceCandidate",
]
