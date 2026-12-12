# AutoMARC

Aplicativo open source para identificar livros pelo código de barras (ISBN) ou pela capa com visão computacional e gerar registros MARC 21 a partir do cruzamento de várias bases bibliográficas.

## O que faz

- Lê o ISBN pelo código de barras na webcam local (`zxing-wasm`) ou usando um celular pareado via GitHub Pages e WebRTC.
- Consulta catálogos em paralelo (Z39.50, SRU e REST) e mescla os registros MARC 21 por autoridade, mantendo a consistência entre AACR2 e RDA.
- Mostra um revisor visual com a procedência de cada campo e as alternativas vindas de outras bases.
- Exporta registros individuais ou em lote nos formatos `.mrc` (ISO 2709), `.xml` (MARCXML) e `.mrk` (MarcEdit).
- Inclui um pipeline opcional de visão computacional para capas sem código de barras, passando por pré-processamento, RapidOCR em CPU e VLM (Gemini, APIs compatíveis com OpenAI ou Ollama).

## Arquitetura

| Camada | Tecnologia |
|---|---|
| Casca desktop | Tauri v2 (Rust mínima) + React 19 + TypeScript + Vite + Tailwind + shadcn/ui |
| App móvel | Página web estática (React/TS + Vite) para GitHub Pages (HTTPS) |
| Sinalização | Cloudflare Worker e Durable Objects (handshake WebRTC e fallback WS) |
| Sidecar local | Python 3.12+ FastAPI + uvicorn + pymarc + SQLite (`uv`) |
| Código de barras | `zxing-wasm` (front) / `zxing-cpp` (fallback Python) |
| OCR | `rapidocr-onnxruntime` (CPU) + `Pillow`/`opencv-python-headless` |
| Conectores | Z39.50 (`yaz-client`/`libyaz`), SRU (LoC), REST (Open Library, Google Books, CBL/BrasilAPI) |

## Estrutura do monorepo

```
marc-scanner/
├── apps/
│   ├── desktop/              # Tauri v2 + React (scanner, revisor MARC, fila em lote)
│   │   └── src-tauri/        # Casca Rust: sidecar Python, porta efêmera, keyring, diálogos
│   ├── mobile-cam/           # App web estático (GitHub Pages, câmera do celular)
│   └── signaling-worker/     # Cloudflare Worker e Durable Object (WebRTC signaling)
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
```

## Requisitos

- Node.js 20+ e pnpm (frontend)
- Python 3.12+ e `uv` (backend sidecar)
- Rust e `cargo` (necessários apenas para o build local do Tauri; opcionais se você for trabalhar só em Python ou TypeScript)
- Git

## Setup rápido

O jeito mais rápido de colocar tudo para rodar:

```bash
# 1. Clone
git clone https://github.com/Jesusofkk/AutoMARC.git
cd AutoMARC

# 2. Backend (Python)
cd backend && uv sync

# 3. Frontend (JS)
cd .. && pnpm install

# 4. Inicie o sidecar Python
cd backend && uv run uvicorn app.api.main:app --host 127.0.0.1 --port 0

# 5. Em outro terminal, inicie o desktop
cd apps/desktop && pnpm run dev
```

> No Windows, o `pnpm install` pode encerrar com `ERR_PNPM_IGNORED_BUILDS` (`esbuild`, `sharp`, `workerd`). Isso não impede os testes em Python nem o build do Vite. Se quiser habilitar os builds nativos em JS, rode `pnpm approve-builds`.

> O build local do Tauri exige a toolchain Rust (`cargo`). Se não tiver, o empacotamento fica por conta do CI/CD (`release-desktop.yml`).

### Variáveis de ambiente (opcional)

Se precisar configurar chaves localmente, crie um arquivo `.env` na raiz da pasta `backend`:

```env
# Chave VLM apenas para desenvolvimento (produção use o keyring do SO via Tauri)
GOOGLE_BOOKS_API_KEY=sua_chave_aqui
```

> As chaves de VLM **não** trafegam pelo GitHub Pages nem pelo Cloudflare Worker. Em produção, ficam guardadas no cofre de credenciais do sistema operacional (Windows Credential Manager ou Linux Secret Service) via `keyring` e o plugin do Tauri.

### App móvel (celular via GitHub Pages)

O `apps/mobile-cam` é uma página estática publicada no GitHub Pages pelo workflow `deploy-pages.yml`. Abra a URL publicada no celular e escaneie o QR Code exibido no desktop para parear via WebRTC (com fallback para WebSocket em redes com *AP Isolation*).

## Uso

1. Aponte a webcam para o código de barras da capa ou digite o ISBN manualmente.
2. O app consulta os catálogos em paralelo: Z39.50 (BN, USP/Dedalus, Pergamum), SRU (Library of Congress) e REST (Open Library, Google Books, CBL/BrasilAPI).
3. No revisor visual de MARC 21, confira cada campo com a fonte de origem (`source_id`), o marcador de mesclagem (`is_merged`) e as alternativas trazidas de outras bases (`alternatives`).
4. Baixe ou copie o registro em `.mrc`, `.xml` ou `.mrk`, ou mande para a fila em lote para gerar uma exportação consolidada.
5. Para usar o celular como leitor, exiba o QR Code no desktop e aponte a câmera do aparelho para o código de barras ou para a capa. O resultado volta para o computador por WebRTC P2P (ou via relay WebSocket).

## Segurança

- O sidecar escuta estritamente em `127.0.0.1`, nunca em `0.0.0.0`.
- A porta é efêmera e sorteada pelo Tauri.
- Toda requisição precisa incluir o cabeçalho `X-Local-Token`.
- O cabeçalho `Origin` é validado para aceitar somente a origem do Tauri.
- As chaves de VLM ficam apenas no cofre de credenciais do sistema operacional (`keyring`), nunca no frontend nem no signaling worker.

## CI/CD

- `ci.yml`: roda lint (`ruff`), typecheck (`mypy` e `tsc`) e testes (`pytest` e `vitest`) em pushes e pull requests.
- `deploy-pages.yml`: gera o build estático do Vite para `apps/mobile-cam` e publica no GitHub Pages (HTTPS).
- `release-desktop.yml`: dispara em tags semânticas (`v*.*.*`), gera o executável do sidecar com PyInstaller e compila o Tauri para Windows (`.exe`/`.msi`) e Linux (`.AppImage`/`.deb`), anexando os arquivos ao GitHub Release.

## Desenvolvimento

As convenções de código e comandos estão no próprio repositório (arquivos de fonte e scripts de CI/CD).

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

## Instaladores prontos

Não quer instalar dependências? Baixe os instaladores prontos da [release v1.0.0](https://github.com/Jesusofkk/AutoMARC/releases/tag/v1.0.0):

- `AutoMARC-0.1.0-x64-setup.exe` (instalador NSIS para Windows)
- `AutoMARC-0.1.0-x64-en-US.msi` (Windows Installer)

Os instaladores incluem o sidecar Python empacotado, modelos ONNX do RapidOCR, yaz-client para Z39.50 e a interface desktop Tauri — não é preciso instalar Python, Node ou Rust manualmente.

## Licença

Open source.
