# MARC Scanner

Aplicativo open source de identificação de livros (por código de barras/ISBN ou capa via visão computacional) e geração automatizada de registros **MARC 21** a partir do cruzamento de múltiplas bases bibliográficas.

## O que faz

- Lê ISBN por código de barras na webcam local (`zxing-wasm`) ou pelo celular pareado (GitHub Pages + WebRTC).
- Consulta catálogos em paralelo (Z39.50, SRU, REST) e mescla registros MARC 21 por autoridade, preservando consistência AACR2 vs. RDA.
- Exibe revisor visual com origem (procedência) de cada campo e alternativas de outras bases.
- Exporta registros unitários ou em lote nos formatos `.mrc` (ISO 2709), `.xml` (MARCXML) e `.mrk` (MarcEdit).
- Pipeline de visão opcional para capas sem código de barras: pré-processamento → RapidOCR (CPU) → VLM (Gemini / OpenAI-compatible / Ollama).

## Arquitetura (resumo)

| Camada | Tecnologia |
|---|---|
| Casca desktop | Tauri v2 (Rust mínima) + React 19 + TypeScript + Vite + Tailwind + shadcn/ui |
| App móvel | Página web estática (React/TS + Vite) para GitHub Pages (HTTPS) |
| Sinalização | Cloudflare Worker + Durable Objects (handshake WebRTC + fallback WS) |
| Sidecar local | Python 3.12+ FastAPI + uvicorn + pymarc + SQLite (`uv`) |
| Código de barras | `zxing-wasm` (front) / `zxing-cpp` (fallback Python) |
| OCR | `rapidocr-onnxruntime` (CPU) + `Pillow`/`opencv-python-headless` |
| Conectores | Z39.50 (`yaz-client`/`libyaz`), SRU (LoC), REST (Open Library, Google Books, CBL/BrasilAPI) |

## Estrutura do monorepo

```
marc-scanner/
├── apps/
│   ├── desktop/              # Tauri v2 + React (scanner, revisor MARC, fila em lote)
│   │   └── src-tauri/        # Casca Rust: sidecar Python, porta efemera, keyring, diálogos
│   ├── mobile-cam/           # App web estático (GitHub Pages, câmera do celular)
│   └── signaling-worker/     # Cloudflare Worker + Durable Object (WebRTC signaling)
├── packages/
│   └── rtc-barcode/          # Lib TS compartilhada (WebRTC P2P + zxing-wasm + contratos TS)
├── backend/
│   ├── app/
│   │   ├── api/              # FastAPI: /health, /catalog/lookup, /batch/*, /vision/analyze
│   │   ├── marc/             # ISBN-10/13, encoding MARC, mesclagem, exportadores pymarc
│   │   ├── sources/          # CatalogSource: Z39.50, SRU, REST
│   │   ├── storage/          # SQLite: lookup_cache, sessions, batch_items
│   │   └── vision/           # Cascata: pré-processamento, RapidOCR, adaptadores VLM
│   └── tests/                # Testes (pytest) com fixtures MARC 21
├── .github/workflows/        # ci.yml, deploy-pages.yml, release-desktop.yml
├── pnpm-workspace.yaml
├── AGENTS.md                 # Convenções de código e comandos
└── PROGRESS.md               # Ledger de execução
```

## Requisitos

- **Node.js** 20+ e **pnpm** (frontend)
- **Python** 3.12+ e **uv** (backend sidecar)
- **Rust** + **cargo** (apenas para build local do Tauri; opcional para desenvolvimento Python/TS)
- **Git**

## Setup

### 1. Clone e dependências

```bash
git clone https://github.com/Jesusofkk/AutoMARC.git
cd AutoMARC

# Backend Python (uv)
cd backend && uv sync

# Frontend/JS (pnpm)
cd .. && pnpm install
```

> No Windows, o `pnpm install` pode encerrar com `ERR_PNPM_IGNORED_BUILDS` (esbuild, sharp, workerd). Isso não bloqueia testes Python nem o build Vite. Para habilitar build nativo JS: `pnpm approve-builds`.

### 2. Variáveis de ambiente (opcional)

Crie `.env` na raiz do backend se desejar:

```env
# Chave VLM apenas para desenvolvimento (produção use o keyring do SO via Tauri)
GOOGLE_BOOKS_API_KEY=sua_chave_aqui
```

> Chaves de VLM **não** trafegam pelo GitHub Pages nem pelo Cloudflare Worker. Em produção são armazenadas no cofre de credenciais do SO (Windows Credential Manager / Linux Secret Service) via `keyring` e plugin Tauri.

### 3. Executar o sidecar Python

```bash
cd backend
uv run uvicorn app.api.main:app --host 127.0.0.1 --port 0
```

O sidecar escuta estritamente em `127.0.0.1` (porta efemera) e exige o cabeçalho `X-Local-Token`.

### 4. Executar o app desktop (Tauri)

```bash
cd apps/desktop
pnpm run dev   # ou pnpm run build para build de produção
```

Requer toolchain Rust (`cargo`). Caso não tenha Rust instalado, o build do Tauri fica para o CI/CD (`release-desktop.yml`).

### 5. App móvel (celular via GitHub Pages)

O app `apps/mobile-cam` é estático e publicado no GitHub Pages via workflow `deploy-pages.yml`. Acesse a URL publicada, leia o QR Code exibido pelo desktop para pareamento via WebRTC (ou fallback WebSocket em redes com *AP Isolation*).

## Uso

1. **Ler ISBN**: aponte a webcam para o código de barras da capa ou digite o ISBN manualmente.
2. **Consultar catálogos**: o app consulta em paralelo Z39.50 (BN, USP/Dedalus, Pergamum), SRU (Library of Congress) e REST (Open Library, Google Books, CBL/BrasilAPI).
3. **Revisar MARC 21**: o revisor visual mostra cada campo com sua fonte de origem (`source_id`), se foi mesclado (`is_merged`) e alternativas de outras bases (`alternatives`).
4. **Exportar**: baixe/copie o registro em `.mrc`, `.xml` ou `.mrk`, ou adicione à fila em lote para exportação consolidada.
5. **Parear celular**: exiba o QR Code no desktop, aponte a câmera do celular para ler ISBN ou capturar a capa, o resultado volta via WebRTC P2P (ou relay WebSocket).

## Segurança

- Sidecar bind estrito em `127.0.0.1`, nunca `0.0.0.0`.
- Porta efemera sorteada pelo Tauri.
- Cabeçalho `X-Local-Token` exigido em toda requisição.
- Validação de `Origin` (apenas origem Tauri).
- Chaves VLM apenas no cofre de credenciais do SO (`keyring`); nunca no front nem no signaling worker.

## CI/CD

- `ci.yml`: lint (ruff), typecheck (mypy/tsc) e testes (pytest + vitest) em push/PR.
- `deploy-pages.yml`: build estático Vite de `apps/mobile-cam` e publicação no GitHub Pages (HTTPS).
- `release-desktop.yml`: disparado por tag semântica (`v*.*.*`), matriz Windows (.exe/.msi) + Linux (.AppImage/.deb), PyInstaller do sidecar + build Tauri, anexado ao GitHub Release.

## Desenvolvimento

Convenções e comandos em `AGENTS.md`; ledger de execução em `PROGRESS.md`.

```bash
# Backend
cd backend && uv run pytest          # testes
cd backend && uv run ruff check .    # lint
cd backend && uv run mypy .          # typecheck

# Frontend
pnpm --filter apps/desktop run build
pnpm --filter apps/mobile-cam run build
pnpm --filter packages/rtc-barcode run typecheck
```

## Licença

Open source.
