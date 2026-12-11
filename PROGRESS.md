# MARC Scanner — PROGRESS.md (ledger de execução)

## Contexto
- Repo: /c/Users/luizh/orca/workspaces/AutoMARC/cusk, branch luizh/feat-marc-scanner-orchestrator
- Spec: C:\Users\luizh\.gemini\antigravity\scratch\marc-scanner\ARCHITECTURE.md
- Ambiente: node 22.17.0, pnpm 12.15.0, Python 3.14.9, uv 0.11.5. Rust/cargo AUSENTE (ver Ruling abaixo).
## Pool de runtimes (preflight OK)
- Hermes (`delegate_task`): ONLINE — autenticado via ambiente Hermes.
- OpenAI Codex (`codex-cli 0.174.0`, `codex exec`): ONLINE — `~/.codex` com auth.json presente; `codex exec [prompt]` suporte não-interativo confirmado.
- Google Antigravity (`agy.exe`): ONLINE — `agy models` lista modelos; `--print` / `--prompt` para prompt único não-interativo; `dangerously-skip-permissions` disponível.
- Antigravity Python SDK (`google.antigravity`): UNAVAILABLE (módulo não instalado) — usar apenas CLI `agy`.

## Onda 0 — Fundação do monorepo e contratos (EM ANDAMENTO)
- AGENTS.md: criado (convenções, comandos, regras de escopo).
- PROGRESS.md: criado (este ledger).
- Em execução: worker Wave-0 criando pnpm-workspace.yaml, apps/desktop, apps/mobile-cam, apps/signaling-worker, packages/rtc-barcode, backend/pyproject.toml, modelos Pydantic + tipos TS, fixtures MARC 21 e smoke test.

Regras: ver AGENTS.md.

---
Ruling: prosseguir com Onda 0 sem Rust instalado — `cargo check`/build Tauri não pode ser verificado localmente e é registrado como concern; não bloqueia o restante da onda. — Motivo: Rust não está no PATH; instalar toolchain é mudança de ambiente, não decisão de especificação. — Impacto: verificação do gate de build Tauri fica para o CI/CD do GitHub Actions (ou após o usuário instalar Rust).

## Onda 0 — RESULTADO (CONCLUÍDA)
- Status: SUCCESS — todos os arquivos do scaffold criados (40 arquivos listados no relatório do worker).
- `uv run pytest` (backend): 5 passed, exit_code 0 (3 testes MARC 21 UTF-8/MARC-8/Latin-1 + 2 modelos Pydantic).
- `pnpm install` (raiz): dependências baixadas ao store (+192) + pnpm-lock.yaml gerado; linkagem do node_modules pendente por ERR_PNPM_IGNORED_BUILDS (builds nativos exigem aprovação interativa no Windows; não bloqueia escopo Python/scaffold).
- Concerns registrados: cargo/Rust ausente; `lxml` removido do pyproject (não compila no Windows/Python 3.14); builds nativos JS pendentes.

## Onda 1 — Núcleo MVP (PLANEJADA, roteamento por especialidade)
- Worker 1A (backend marc/storage + testes) → Codex — CONCLUÍDA (SUCCESS, 46 passed, mypy/ruff verdes no escopo).
- Worker 1B (backend sources/api + testes) → Codex — CONCLUÍDA (SUCCESS, 63 passed todo o backend).
- Worker 1C (packages/rtc-barcode barcode + apps/desktop UI) → Antigravity — CONCLUÍDA (SUCCESS, typecheck OK, vite build OK, 6/6 testes OK).
- Revisor read-only Onda 1 → Hermes — CONCLUÍDA (SUCCESS, 43 arquivos revisados, 6 findings: 1 medio, 5 baixos, nenhum alto; gate Onda 1 LIBERADO).
  * Medio (CORRIGIDO): apps/desktop/src/lib/marc-parser.ts + IsbnInput.tsx — campo `enabled` adicionado a SourceCatalogMeta; bn_br/usp_dedalus/pergamum (Z39.50) desabilitados na UI até a Onda 3; render filtrado por `src.enabled`.
  * Baixos pendentes (concerns, nao bloqueiam): heurística Leader[9] em encoding.py; validação explícita AACR2/RDA em merge.py; keyring VLM não implementado (chaves via env); correspondência de capa por 245 vs ISBN-13 em routes.py; CBL propaga HTTPStatusError em cbl.py.
- Máx. 3 workers em paralelo, diretorios/arquivos disjuntos.

## Onda 3 — Z39.50 Brasileiro, Visao Computacional e CI/CD (CONCLUÍDA)
- Worker 3A (backend Z39.50 yaz-client BN/USP/Pergamum) → Codex — CONCLUÍDA (SUCCESS, 27 passed, suíte backend 118 passed).
- Worker 3B (backend visão RapidOCR/VLM + tela VLM config desktop) → Antigravity — CONCLUÍDA (SUCCESS, 27 passed, suíte backend 86 passed, tsc/vite OK).
- Worker 3C (.github/workflows CI/CD + PyInstaller) → Codex — CONCLUÍDA (SUCCESS, PyInstaller sidecar 158 MB, 3 workflows YAML válidos, smoke test autenticado OK).
- Revisor read-only Onda 3 → Hermes — CONCLUÍDA (SUCCESS, 94 arquivos revisados, 3 findings: 1 medio, 2 baixos, nenhum alto; AUDITORIA FINAL LIBERADA).
  * Medio: backend/app/models.py — 5 ocorrencias UP045 (Optional[str] vs str | None), corrigivel com ruff --fix.
  * Baixo: backend/pyproject.toml — [tool.uv.dev-dependencies] depreciado; migrar para dependency-groups.dev.
  * Baixo: backend/app/marc/merge.py — regra AACR2 vs RDA aplicada implicitamente, sem guarda/comentario de invariante explicito.

## STATUS GERAL — PROJETO MARC SCANNER COMPLETO (todas as 3 ondas + auditoria final)
- Onda 0 (fundacao): SUCCESS — scaffold monorepo (40 arquivos), pytest 5 passed.
- Onda 1 (MVP backend+frontend): SUCCESS — 1A 46 passed, 1B 64 passed, 1C build+6/6; revisor liberou gate (achado medio corrigido: fontes Z39.50 desabilitadas na UI).
- Onda 2 (celular/WebRTC/Tauri): SUCCESS — 2A 20/20 testes, 2B 9/9 + build GitHub Pages, 2C 8 testes API + schema Tauri v2; revisor liberou gate (achado medio corrigido: caminho relativo index.html).
- Onda 3 (Z39.50/visao/CI-CD): SUCCESS — 3A 27 passed, 3B 27 passed + suíte 86 passed, 3C PyInstaller 158 MB + 3 workflows YAML válidos; revisor final liberou auditoria (nenhum achado alto).
- Testes totais: backend 118 passed, mobile-cam 9 passed, signaling-worker 20 passed; mypy limpo 34 arquivos; ruff apenas 5 UP045 preexistentes.
- Concerns nao-bloqueantes: cargo/Rust ausente localmente (CI/CD cobre), pnpm ERR_PNPM_IGNORED_BUILDS no Windows, chave VLM por env em dev (nao usar em release), Z39.50 testado com substitutos (sem servidores reais).

## Onda 2 — Câmera do Celular (GitHub Pages), WebRTC + Fallback e Casca Tauri (CONCLUÍDA)
- Worker 2A (apps/signaling-worker: Cloudflare Worker + Durable Object) → Antigravity — CONCLUÍDA (SUCCESS, typecheck OK, wrangler dry-run OK, 20/20 testes unitários).
- Worker 2B (packages/rtc-barcode/src/rtc + apps/mobile-cam) → Antigravity — CONCLUÍDA (SUCCESS, typecheck OK, 9/9 testes, vite build estático OK para GitHub Pages).
- Worker 2C (apps/desktop/src-tauri: casca Rust Tauri v2, sidecar, keyring) → Codex — CONCLUÍDA (SUCCESS, 8 testes API OK, schema Tauri v2 validado; cargo check/cargo test não executados por ausência de Rust local → concern para CI/CD).
- Revisor read-only Onda 2 → Hermes — CONCLUÍDA (SUCCESS, 34 arquivos revisados, 2 findings: 1 medio, 1 baixo, nenhum alto; gate Onda 2 LIBERADO).
  * Medio (CORRIGIDO): apps/mobile-cam/index.html — caminho absoluto "/src/main.tsx" alterado para "./src/main.tsx" (funciona em GitHub Pages subpath).
  * Baixo (observacao): apps/signaling-worker/wrangler.toml — compatibility_date desatualizado (2024-01-01), sem segredos VLM/API expostos (correto por design).

