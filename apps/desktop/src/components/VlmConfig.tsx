import { useCallback, useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  KeyRound,
  Loader2,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  deleteVlmApiKeyViaSidecar,
  getVlmProviderStatus,
  saveVlmApiKeyViaSidecar,
  testVlmConnection,
  type SidecarConnectionConfig,
  type VlmConnectionTestResponse,
  type VlmProviderId,
} from "@/lib/api";

/**
 * Identificador do enum Rust `ProvedorVlm` em `apps/desktop/src-tauri/src/keyring.rs`.
 */
type TauriProvedorVlm = "gemini" | "open_ai_compativel";

export interface VlmPreferences {
  enabled: boolean;
  provider: VlmProviderId;
  model: string;
  baseUrl: string;
}

export interface VlmConfigProps {
  sidecarConfig: SidecarConnectionConfig;
  value?: VlmPreferences;
  onChange?: (next: VlmPreferences) => void;
  onNotify?: (message: string, tone: "success" | "error" | "info") => void;
}

interface ProviderDefinition {
  id: VlmProviderId;
  tauriProvider: TauriProvedorVlm | null;
  label: string;
  badge: string;
  description: string;
  defaultModel: string;
  defaultBaseUrl: string;
  requiresKey: boolean;
  allowsCustomBaseUrl: boolean;
  keyPlaceholder: string;
}

const PROVIDERS: ProviderDefinition[] = [
  {
    id: "gemini",
    tauriProvider: "gemini",
    label: "Google Gemini API",
    badge: "Nuvem (BYOK)",
    description:
      "Recomendado para capas estilizadas. Possui camada gratuita com a chave do próprio usuário.",
    defaultModel: "gemini-2.0-flash",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    requiresKey: true,
    allowsCustomBaseUrl: false,
    keyPlaceholder: "AIza...",
  },
  {
    id: "openai",
    tauriProvider: "open_ai_compativel",
    label: "OpenAI-compatible",
    badge: "OpenRouter / Groq / OpenAI",
    description:
      "Qualquer endpoint compatível com Chat Completions com suporte a imagem e JSON estrito.",
    defaultModel: "gpt-4o-mini",
    defaultBaseUrl: "https://api.openai.com/v1",
    requiresKey: true,
    allowsCustomBaseUrl: true,
    keyPlaceholder: "sk-...",
  },
  {
    id: "ollama",
    tauriProvider: null,
    label: "Ollama Local",
    badge: "100% Offline",
    description:
      "Executa modelos multimodais localmente (ex.: qwen2.5vl) sem envio de imagens para a internet.",
    defaultModel: "qwen2.5vl",
    defaultBaseUrl: "http://127.0.0.1:11434",
    requiresKey: false,
    allowsCustomBaseUrl: true,
    keyPlaceholder: "",
  },
];

function getProviderDefinition(id: VlmProviderId): ProviderDefinition {
  return PROVIDERS.find((item) => item.id === id) ?? PROVIDERS[0];
}

/**
 * Consulta o cofre nativo do sistema operacional via comando IPC do Tauri
 * (`chave_vlm_configurada`), usando o sidecar local autenticado como fallback
 * quando em modo navegador de desenvolvimento.
 */
async function checkKeyConfiguredInVault(
  sidecarConfig: SidecarConnectionConfig,
  provider: ProviderDefinition,
): Promise<{ configured: boolean; source: "tauri-keyring" | "sidecar-keyring" | "local" }> {
  if (!provider.requiresKey) {
    return { configured: true, source: "local" };
  }

  if (isTauri() && provider.tauriProvider) {
    try {
      const configured = await invoke<boolean>("chave_vlm_configurada", {
        provedor: provider.tauriProvider,
      });
      return { configured, source: "tauri-keyring" };
    } catch {
      // Caso o comando nativo não esteja disponível, consulta o status via sidecar local
    }
  }

  const status = await getVlmProviderStatus(sidecarConfig, provider.id);
  return { configured: status.configured, source: "sidecar-keyring" };
}

/**
 * Grava a chave exclusivamente no cofre de credenciais do SO (keyring).
 * Nunca persiste segredos em localStorage, sessionStorage ou estado global da UI.
 */
async function persistKeyInVault(
  sidecarConfig: SidecarConnectionConfig,
  provider: ProviderDefinition,
  apiKey: string,
): Promise<"tauri-keyring" | "sidecar-keyring"> {
  if (!provider.requiresKey) {
    return "sidecar-keyring";
  }

  if (isTauri() && provider.tauriProvider) {
    try {
      await invoke("salvar_chave_vlm", {
        provedor: provider.tauriProvider,
        chave: apiKey,
      });
      return "tauri-keyring";
    } catch {
      // Fallback para gravação direta no cofre do SO via sidecar Python local autenticado
    }
  }

  await saveVlmApiKeyViaSidecar(sidecarConfig, {
    provider: provider.id,
    api_key: apiKey,
  });
  return "sidecar-keyring";
}

/**
 * Remove a chave do cofre de credenciais do SO.
 */
async function removeKeyFromVault(
  sidecarConfig: SidecarConnectionConfig,
  provider: ProviderDefinition,
): Promise<void> {
  if (!provider.requiresKey) {
    return;
  }

  if (isTauri() && provider.tauriProvider) {
    try {
      await invoke("remover_chave_vlm", {
        provedor: provider.tauriProvider,
      });
      return;
    } catch {
      // Fallback para remoção via sidecar local autenticado
    }
  }

  await deleteVlmApiKeyViaSidecar(sidecarConfig, provider.id);
}

/**
 * Tela de configuração opcional da Camada 3 (VLM) no aplicativo desktop.
 *
 * Permite ativar/desativar o fallback VLM, alternar entre Google Gemini,
 * OpenAI-compatible e Ollama local, armazenar a chave no cofre de credenciais
 * do SO (via IPC Tauri / keyring) e testar a conectividade.
 */
export function VlmConfig({
  sidecarConfig,
  value,
  onChange,
  onNotify,
}: VlmConfigProps) {
  const [prefs, setPrefs] = useState<VlmPreferences>(
    () =>
      value ?? {
        enabled: false,
        provider: "gemini",
        model: PROVIDERS[0].defaultModel,
        baseUrl: PROVIDERS[0].defaultBaseUrl,
      },
  );

  // A chave digitada permanece apenas em estado efêmero do campo até o envio ao cofre
  const [apiKeyDraft, setApiKeyDraft] = useState<string>("");
  const [keyConfigured, setKeyConfigured] = useState<boolean>(false);
  const [vaultSource, setVaultSource] = useState<
    "tauri-keyring" | "sidecar-keyring" | "local" | null
  >(null);
  const [isCheckingVault, setIsCheckingVault] = useState<boolean>(false);
  const [isSavingKey, setIsSavingKey] = useState<boolean>(false);
  const [isRemovingKey, setIsRemovingKey] = useState<boolean>(false);
  const [isTesting, setIsTesting] = useState<boolean>(false);
  const [testResult, setTestResult] = useState<VlmConnectionTestResponse | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const activeProvider = getProviderDefinition(prefs.provider);

  useEffect(() => {
    if (value) {
      setPrefs(value);
    }
  }, [value]);

  const updatePrefs = useCallback(
    (next: VlmPreferences) => {
      setPrefs(next);
      onChange?.(next);
    },
    [onChange],
  );

  const refreshVaultStatus = useCallback(async () => {
    setIsCheckingVault(true);
    setErrorMessage(null);
    try {
      const result = await checkKeyConfiguredInVault(sidecarConfig, activeProvider);
      setKeyConfigured(result.configured);
      setVaultSource(result.source);
    } catch (err) {
      setKeyConfigured(false);
      setVaultSource(null);
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Não foi possível consultar o cofre de credenciais do sistema.",
      );
    } finally {
      setIsCheckingVault(false);
    }
  }, [sidecarConfig, activeProvider]);

  useEffect(() => {
    void refreshVaultStatus();
  }, [refreshVaultStatus]);

  const handleSelectProvider = (providerId: VlmProviderId) => {
    const def = getProviderDefinition(providerId);
    setApiKeyDraft("");
    setTestResult(null);
    setErrorMessage(null);
    updatePrefs({
      ...prefs,
      provider: providerId,
      model: def.defaultModel,
      baseUrl: def.defaultBaseUrl,
    });
  };

  const handleToggleEnabled = () => {
    setErrorMessage(null);
    updatePrefs({
      ...prefs,
      enabled: !prefs.enabled,
    });
  };

  const handleSaveKey = async () => {
    const trimmed = apiKeyDraft.trim();
    if (!trimmed) {
      setErrorMessage("Informe uma chave de API válida antes de salvar no cofre.");
      return;
    }

    setIsSavingKey(true);
    setErrorMessage(null);
    setTestResult(null);
    try {
      const source = await persistKeyInVault(sidecarConfig, activeProvider, trimmed);
      // Limpa imediatamente o segredo da memória da interface
      setApiKeyDraft("");
      setVaultSource(source);
      await refreshVaultStatus();
      onNotify?.(
        `Chave de ${activeProvider.label} salva com segurança no cofre do sistema operacional.`,
        "success",
      );
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Falha ao gravar a chave VLM no cofre de credenciais do sistema.";
      setErrorMessage(msg);
      onNotify?.(msg, "error");
    } finally {
      setIsSavingKey(false);
    }
  };

  const handleRemoveKey = async () => {
    setIsRemovingKey(true);
    setErrorMessage(null);
    setTestResult(null);
    try {
      await removeKeyFromVault(sidecarConfig, activeProvider);
      setApiKeyDraft("");
      await refreshVaultStatus();
      onNotify?.(
        `Chave de ${activeProvider.label} removida do cofre de credenciais.`,
        "info",
      );
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Não foi possível remover a chave do cofre do sistema.";
      setErrorMessage(msg);
      onNotify?.(msg, "error");
    } finally {
      setIsRemovingKey(false);
    }
  };

  const handleTestConnection = async () => {
    setIsTesting(true);
    setErrorMessage(null);
    setTestResult(null);
    try {
      const response = await testVlmConnection(sidecarConfig, {
        provider: prefs.provider,
        model: prefs.model.trim() || activeProvider.defaultModel,
        base_url: activeProvider.allowsCustomBaseUrl
          ? prefs.baseUrl.trim() || activeProvider.defaultBaseUrl
          : undefined,
      });
      setTestResult(response);
      onNotify?.(response.message, response.ok ? "success" : "error");
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Falha ao testar a conexão com o provedor VLM.";
      setErrorMessage(msg);
      onNotify?.(msg, "error");
    } finally {
      setIsTesting(false);
    }
  };

  return (
    <section
      aria-labelledby="vlm-config-heading"
      className="surface-card overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-muted/30 px-5 py-4">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-emerald-100 text-emerald-800">
            <Sparkles className="h-5 w-5" />
          </div>
          <div>
            <h2
              id="vlm-config-heading"
              className="text-sm font-semibold text-foreground"
            >
              Visão Computacional Avançada (VLM Opcional)
            </h2>
            <p className="text-xs text-muted-foreground">
              Acionado apenas quando código de barras e RapidOCR local não
              reconhecem a capa.
            </p>
          </div>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={prefs.enabled}
          onClick={handleToggleEnabled}
          className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${
            prefs.enabled
              ? "border-emerald-300 bg-emerald-600 text-white hover:bg-emerald-700"
              : "border-border bg-white text-muted-foreground hover:bg-secondary"
          }`}
        >
          <span
            className={`h-2 w-2 rounded-full ${
              prefs.enabled ? "bg-white" : "bg-slate-400"
            }`}
          />
          {prefs.enabled ? "VLM ativado" : "VLM desativado"}
        </button>
      </div>

      <div className="space-y-5 p-5">
        {/* Seletor de provedor */}
        <div className="space-y-2">
          <p className="text-xs font-semibold text-foreground">
            Provedor multimodal
          </p>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {PROVIDERS.map((provider) => {
              const selected = prefs.provider === provider.id;
              return (
                <button
                  key={provider.id}
                  type="button"
                  onClick={() => handleSelectProvider(provider.id)}
                  className={`flex flex-col items-start rounded-lg border p-3 text-left transition-colors ${
                    selected
                      ? "border-primary bg-emerald-50/60 ring-1 ring-primary"
                      : "border-border bg-white hover:bg-muted/40"
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      {provider.label}
                    </span>
                    {provider.id === "ollama" ? (
                      <Cpu className="h-3.5 w-3.5 text-emerald-700" />
                    ) : (
                      <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
                    )}
                  </div>
                  <span className="mt-1 rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                    {provider.badge}
                  </span>
                  <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
                    {provider.description}
                  </p>
                </button>
              );
            })}
          </div>
        </div>

        {/* Modelo e endpoint */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="vlm-model-input"
              className="mb-1 block text-xs font-medium text-foreground"
            >
              Modelo ({activeProvider.label})
            </label>
            <input
              id="vlm-model-input"
              type="text"
              value={prefs.model}
              onChange={(e) =>
                updatePrefs({ ...prefs, model: e.target.value })
              }
              placeholder={activeProvider.defaultModel}
              className="input-field marc-mono text-xs"
            />
          </div>

          {activeProvider.allowsCustomBaseUrl && (
            <div>
              <label
                htmlFor="vlm-base-url-input"
                className="mb-1 block text-xs font-medium text-foreground"
              >
                URL do servidor
              </label>
              <input
                id="vlm-base-url-input"
                type="url"
                value={prefs.baseUrl}
                onChange={(e) =>
                  updatePrefs({ ...prefs, baseUrl: e.target.value })
                }
                placeholder={activeProvider.defaultBaseUrl}
                className="input-field marc-mono text-xs"
              />
            </div>
          )}
        </div>

        {/* Gerenciamento seguro da chave no cofre do SO (keyring) */}
        {activeProvider.requiresKey ? (
          <div className="space-y-3 rounded-lg border border-border bg-slate-50/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-primary" />
                <span className="text-xs font-semibold text-foreground">
                  Chave de API no cofre do sistema operacional
                </span>
              </div>

              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                    keyConfigured
                      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                      : "border-amber-200 bg-amber-50 text-amber-800"
                  }`}
                >
                  {isCheckingVault ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Verificando cofre…
                    </>
                  ) : keyConfigured ? (
                    <>
                      <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                      Chave salva no cofre
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3 w-3 text-amber-600" />
                      Chave não configurada
                    </>
                  )}
                </span>

                <button
                  type="button"
                  onClick={() => void refreshVaultStatus()}
                  disabled={isCheckingVault}
                  className="btn-ghost p-1 text-xs"
                  title="Reconsultar status da credencial no cofre do SO"
                  aria-label="Atualizar status do cofre"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${isCheckingVault ? "animate-spin" : ""}`}
                  />
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-[220px] flex-1">
                <label
                  htmlFor="vlm-api-key-input"
                  className="mb-1 block text-[11px] font-medium text-muted-foreground"
                >
                  {keyConfigured
                    ? "Substituir chave salva no cofre"
                    : "Informar nova chave de API"}
                </label>
                <input
                  id="vlm-api-key-input"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={apiKeyDraft}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  placeholder={activeProvider.keyPlaceholder}
                  className="input-field marc-mono text-xs"
                />
              </div>

              <button
                type="button"
                disabled={isSavingKey || !apiKeyDraft.trim()}
                onClick={() => void handleSaveKey()}
                className="btn-primary py-2 text-xs"
              >
                {isSavingKey ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Salvando…
                  </>
                ) : (
                  <>
                    <KeyRound className="h-3.5 w-3.5" />
                    Salvar no cofre
                  </>
                )}
              </button>

              {keyConfigured && (
                <button
                  type="button"
                  disabled={isRemovingKey}
                  onClick={() => void handleRemoveKey()}
                  className="btn-danger py-2 text-xs"
                  title="Remover credencial armazenada no cofre do SO"
                >
                  {isRemovingKey ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  Remover
                </button>
              )}
            </div>

            <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-700" />
              <span>
                Armazenamento exclusivo no cofre nativo do SO (
                <span className="marc-mono">
                  {vaultSource === "tauri-keyring"
                    ? "Tauri IPC / keyring"
                    : "keyring local"}
                </span>
                ). Nenhuma chave é gravada no navegador nem enviada ao GitHub
                Pages ou Cloudflare Worker.
              </span>
            </p>
          </div>
        ) : (
          <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-950">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
            <div>
              <p className="font-semibold">Execução local sem chave de API</p>
              <p className="mt-0.5 text-emerald-900/80">
                O Ollama processa as capas localmente em{" "}
                <span className="marc-mono">{prefs.baseUrl}</span>. Certifique-se
                de ter o modelo baixado com{" "}
                <span className="marc-mono">ollama pull {prefs.model || "qwen2.5vl"}</span>.
              </p>
            </div>
          </div>
        )}

        {/* Mensagens de erro e resultado do teste de conexão */}
        {errorMessage && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
            <span>{errorMessage}</span>
          </div>
        )}

        {testResult && (
          <div
            role="status"
            className={`flex items-start gap-2 rounded-lg border p-3 text-xs ${
              testResult.ok
                ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                : "border-red-200 bg-red-50 text-red-900"
            }`}
          >
            {testResult.ok ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
            ) : (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
            )}
            <div className="min-w-0 flex-1">
              <p className="font-semibold">
                {testResult.ok
                  ? "Conexão validada com sucesso"
                  : "Falha no teste de conexão"}
              </p>
              <p className="mt-0.5">{testResult.message}</p>
              {typeof testResult.latency_ms === "number" && (
                <p className="mt-1 text-[11px] opacity-80">
                  Latência: {testResult.latency_ms} ms
                </p>
              )}
            </div>
          </div>
        )}

        {/* Ação de teste de conectividade */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <span className="text-[11px] text-muted-foreground">
            Saída contratada: JSON estrito (título, subtítulo, autores, editora,
            edição, ISBN e confiança).
          </span>

          <button
            type="button"
            disabled={isTesting || (activeProvider.requiresKey && !keyConfigured)}
            onClick={() => void handleTestConnection()}
            className="btn-secondary text-xs"
          >
            {isTesting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Testando conexão…
              </>
            ) : (
              <>
                <PlugZap className="h-3.5 w-3.5" />
                Testar conexão
              </>
            )}
          </button>
        </div>
      </div>
    </section>
  );
}
