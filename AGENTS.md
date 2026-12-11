# MARC Scanner — AGENTS.md (convenções do repositório)

## Projeto
Aplicativo open source (Tauri v2 + React 19/TS + sidecar Python FastAPI) para leitura de ISBN/capa e geração de registros MARC 21. Monorepo com pnpm workspaces + `uv` no backend.

## Regras obrigatórias
1. **Sem stubs**: nada de `TODO`, `pass`, `...` ou placeholders no código entregue. Código funcional completo, com testes do seu escopo.
2. **Propriedade exclusiva**: cada subagente edita apenas os arquivos do seu escopo (zero sobreposição de escrita entre workers de uma mesma onda).
3. **Segurança local**: sidecar escuta apenas em `127.0.0.1`, porta efêmera, valida `Origin` e exige `X-Local-Token`. Chaves VLM só no cofre do SO (`keyring`) — nunca no front nem no signaling worker.
4. **Encoding MARC**: inspecionar `Leader[9]` (` ` vs `a`); MARC-8/ISO-8859-1 → UTF-8 antes de gravar.
5. **Idioma**: comentários, mensagens de erro e UI em português do Brasil.

## Comandos
- Backend: `cd backend && uv run pytest` (testes), `uv run ruff check .` (lint), `uv run mypy .` (typecheck).
- Frontend: `pnpm install` (raiz), `pnpm --filter <app> run build` / `run lint` / `run typecheck`.
- Rust/Tauri: `cargo check` — apenas se a toolchain Rust estiver instalada.

## Dono dos arquivos
O orquestrador edita diretamente apenas `AGENTS.md` e `PROGRESS.md`. Todo código-fonte, teste, workflow e configuração de build vai por `delegate_task`.
