import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Edit3,
  FileText,
  Layers,
  Loader2,
  Plus,
  Save,
  Sparkles,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import {
  formatIsbn13,
  type CatalogLookupResponse,
  type MarcFieldProvenance,
} from "@/lib/contracts";
import {
  applyAlternativeToField,
  buildSourceSummary,
  extractBookSummary,
  formatFieldValue,
  getSourceMeta,
  getTagLabel,
  isControlTag,
  parseMrkRecord,
  parseSubfields,
  serializeMrkRecord,
  type ParsedMarcField,
  type ParsedMarcRecord,
} from "@/lib/marc-parser";

export interface MarcReviewerProps {
  lookupResult: CatalogLookupResponse | null;
  record: ParsedMarcRecord | null;
  provenance: MarcFieldProvenance[];
  onRecordChange: (
    nextRecord: ParsedMarcRecord,
    nextProvenance: MarcFieldProvenance[],
  ) => void;
  onAddToBatch: () => Promise<void>;
  onOpenExportSingle: () => void;
  onCopyMrk: (mrkText: string) => Promise<void>;
  isLoading?: boolean;
  isAddingToBatch?: boolean;
}

type ReviewerTab = "visual" | "mrk";

export function MarcReviewer({
  lookupResult,
  record,
  provenance,
  onRecordChange,
  onAddToBatch,
  onOpenExportSingle,
  onCopyMrk,
  isLoading = false,
  isAddingToBatch = false,
}: MarcReviewerProps) {
  const [activeTab, setActiveTab] = useState<ReviewerTab>("visual");
  const [copied, setCopied] = useState<boolean>(false);
  const [expandedAltFieldId, setExpandedAltFieldId] = useState<string | null>(
    null,
  );
  const [editingFieldId, setEditingFieldId] = useState<string | null>(null);
  const [editInd1, setEditInd1] = useState<string>(" ");
  const [editInd2, setEditInd2] = useState<string>(" ");
  const [editValue, setEditValue] = useState<string>("");

  const [isAddingField, setIsAddingField] = useState<boolean>(false);
  const [newTag, setNewTag] = useState<string>("500");
  const [newInd1, setNewInd1] = useState<string>(" ");
  const [newInd2, setNewInd2] = useState<string>(" ");
  const [newValue, setNewValue] = useState<string>("$a");

  const [mrkDraft, setMrkDraft] = useState<string>("");
  const [mrkDirty, setMrkDirty] = useState<boolean>(false);

  const mrkSerialized = useMemo(
    () => (record ? serializeMrkRecord(record) : ""),
    [record],
  );

  useEffect(() => {
    setMrkDraft(mrkSerialized);
    setMrkDirty(false);
  }, [mrkSerialized]);

  const summary = useMemo(
    () => (record ? extractBookSummary(record) : null),
    [record],
  );

  // Mapeia proveniencia por tag (suporta multiplas ocorrencias da mesma tag em ordem)
  const provenanceByFieldId = useMemo(() => {
    const map = new Map<string, MarcFieldProvenance>();
    if (!record) {
      return map;
    }

    const grouped = new Map<string, MarcFieldProvenance[]>();
    for (const entry of provenance) {
      const tag = entry.tag.toUpperCase();
      const list = grouped.get(tag) ?? [];
      list.push(entry);
      grouped.set(tag, list);
    }

    const usedIndex = new Map<string, number>();
    for (const field of record.fields) {
      const tag = field.tag.toUpperCase();
      const candidates = grouped.get(tag);
      if (!candidates || candidates.length === 0) {
        continue;
      }
      const idx = usedIndex.get(tag) ?? 0;
      const chosen = candidates[Math.min(idx, candidates.length - 1)];
      usedIndex.set(tag, idx + 1);
      map.set(field.id, chosen);
    }

    return map;
  }, [record, provenance]);

  const uniqueSources = useMemo(() => {
    const ids = Array.from(
      new Set(provenance.map((p) => p.source_id).filter(Boolean)),
    );
    return ids.map((id) => getSourceMeta(id));
  }, [provenance]);

  const mergedCount = useMemo(
    () => provenance.filter((p) => p.is_merged).length,
    [provenance],
  );

  const handleCopy = async () => {
    const text = mrkDirty ? mrkDraft : mrkSerialized;
    await onCopyMrk(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const beginEditField = (field: ParsedMarcField) => {
    setEditingFieldId(field.id);
    setEditInd1(field.ind1);
    setEditInd2(field.ind2);
    setEditValue(
      field.isControl
        ? field.controlValue
        : field.subfields.map((sf) => `$${sf.code}${sf.value}`).join(""),
    );
  };

  const saveEditField = (fieldId: string) => {
    if (!record) {
      return;
    }
    const nextFields = record.fields.map((field) => {
      if (field.id !== fieldId) {
        return field;
      }
      if (field.isControl) {
        return { ...field, controlValue: editValue };
      }
      return {
        ...field,
        ind1: editInd1.slice(0, 1) || " ",
        ind2: editInd2.slice(0, 1) || " ",
        subfields: parseSubfields(editValue),
      };
    });

    onRecordChange({ ...record, fields: nextFields }, provenance);
    setEditingFieldId(null);
  };

  const handleDeleteField = (fieldId: string) => {
    if (!record) {
      return;
    }
    const nextFields = record.fields.filter((field) => field.id !== fieldId);
    onRecordChange({ ...record, fields: nextFields }, provenance);
    if (editingFieldId === fieldId) {
      setEditingFieldId(null);
    }
  };

  const handleSelectAlternative = (
    field: ParsedMarcField,
    altValue: string,
  ) => {
    if (!record) {
      return;
    }
    const previousFormatted = formatFieldValue(field);
    const updatedField = applyAlternativeToField(field, altValue);

    const nextFields = record.fields.map((item) =>
      item.id === field.id ? updatedField : item,
    );

    const nextProvenance = provenance.map((prov) => {
      if (prov.tag.toUpperCase() !== field.tag.toUpperCase()) {
        return prov;
      }
      if (!prov.alternatives.includes(altValue)) {
        return prov;
      }
      const nextAlternatives = prov.alternatives
        .filter((item) => item !== altValue)
        .concat(previousFormatted);
      return {
        ...prov,
        is_merged: true,
        alternatives: nextAlternatives,
      };
    });

    onRecordChange({ ...record, fields: nextFields }, nextProvenance);
    setExpandedAltFieldId(null);
  };

  const handleAddCustomField = () => {
    if (!record) {
      return;
    }
    const cleanedTag = newTag.trim().toUpperCase();
    if (!/^[0-9]{3}$/.test(cleanedTag)) {
      return;
    }

    const control = isControlTag(cleanedTag);
    const created: ParsedMarcField = {
      id: `custom-${Date.now()}-${cleanedTag}`,
      tag: cleanedTag,
      isControl: control,
      ind1: control ? " " : newInd1.slice(0, 1) || " ",
      ind2: control ? " " : newInd2.slice(0, 1) || " ",
      controlValue: control ? newValue.trim() : "",
      subfields: control ? [] : parseSubfields(newValue),
    };

    const nextFields = [...record.fields, created].sort((a, b) =>
      a.tag.localeCompare(b.tag),
    );
    const nextProvenance: MarcFieldProvenance[] = [
      ...provenance,
      {
        tag: cleanedTag,
        source_id: "manual",
        is_merged: false,
        alternatives: [],
      },
    ];

    onRecordChange({ ...record, fields: nextFields }, nextProvenance);
    setIsAddingField(false);
    setNewTag("500");
    setNewInd1(" ");
    setNewInd2(" ");
    setNewValue("$a");
  };

  const handleApplyMrkDraft = () => {
    const parsed = parseMrkRecord(mrkDraft);
    onRecordChange(parsed, provenance);
    setMrkDirty(false);
  };

  if (isLoading) {
    return (
      <section className="surface-card flex min-h-[540px] flex-col items-center justify-center gap-4 p-8 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-emerald-50 text-primary">
          <Loader2 className="h-7 w-7 animate-spin" />
        </div>
        <div className="space-y-1.5">
          <h2 className="text-base font-semibold text-foreground">
            Consultando bases bibliográficas em paralelo…
          </h2>
          <p className="max-w-md text-sm text-muted-foreground">
            Normalizando ISBN-10/13, convertendo encoding para UTF-8 e mesclando
            campos MARC 21 por autoridade de catálogo.
          </p>
        </div>
      </section>
    );
  }

  if (!record || !summary) {
    return (
      <section className="surface-card flex min-h-[540px] flex-col items-center justify-center gap-4 p-8 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-emerald-200 bg-emerald-50 text-primary">
          <BookOpen className="h-7 w-7" />
        </div>
        <div className="max-w-lg space-y-2">
          <h2 className="text-lg font-semibold text-foreground">
            Revisor Visual MARC 21
          </h2>
          <p className="text-sm text-muted-foreground">
            Escaneie o código de barras de um livro pela webcam ou digite o ISBN
            no painel à esquerda. O registro consolidado aparecerá aqui com a
            procedência de cada campo, alternativas de outras bases e exportação
            em <span className="font-mono">.mrc</span>,{" "}
            <span className="font-mono">.xml</span> ou{" "}
            <span className="font-mono">.mrk</span>.
          </p>
        </div>
        <div className="mt-2 grid w-full max-w-lg grid-cols-1 gap-2.5 text-left sm:grid-cols-3">
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <p className="text-xs font-semibold text-foreground">
              1. Leitura rápida
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              zxing-wasm lê EAN-13/ISBN em tempo real com conversão automática
              978 ↔ ISBN-10.
            </p>
          </div>
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <p className="text-xs font-semibold text-foreground">
              2. Mesclagem segura
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Preserva consistência AACR2/RDA e mostra qual catálogo originou
              cada campo.
            </p>
          </div>
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <p className="text-xs font-semibold text-foreground">
              3. Exportação em lote
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Pronto para importar no Koha, Biblivre, Pergamum e Aleph em UTF-8.
            </p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="surface-card flex flex-col overflow-hidden">
      {/* Cabecalho bibliografico do livro */}
      <div className="border-b border-border bg-gradient-to-r from-emerald-50/60 via-white to-white p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
          {lookupResult?.cover_url ? (
            <img
              src={lookupResult.cover_url}
              alt={`Capa de ${summary.title}`}
              className="h-28 w-20 shrink-0 rounded-md border border-border bg-slate-100 object-cover shadow-sm"
            />
          ) : (
            <div className="flex h-28 w-20 shrink-0 flex-col items-center justify-center rounded-md border border-dashed border-border bg-muted/60 text-muted-foreground">
              <BookOpen className="h-6 w-6" />
              <span className="mt-1 text-[10px]">Sem capa</span>
            </div>
          )}

          <div className="min-w-0 flex-1 space-y-2">
            <div>
              <h2 className="text-lg font-semibold leading-snug text-foreground">
                {summary.title}
              </h2>
              <p className="text-sm text-muted-foreground">{summary.author}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-700">
              {summary.isbn && (
                <span className="marc-mono rounded-md border border-border bg-white px-2 py-0.5 font-medium">
                  ISBN {formatIsbn13(summary.isbn)}
                </span>
              )}
              {summary.publisher && (
                <span className="rounded-md border border-border bg-white px-2 py-0.5">
                  {summary.publisher}
                  {summary.year ? `, ${summary.year}` : ""}
                </span>
              )}
              {summary.classification && (
                <span className="marc-mono rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 font-medium text-indigo-800">
                  Classificação: {summary.classification}
                </span>
              )}
            </div>

            {/* Resumo de procedencia e candidatos */}
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {uniqueSources.map((src) => (
                <span
                  key={src.id}
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${src.badgeClass}`}
                >
                  {src.label}
                </span>
              ))}
              {mergedCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                  <Sparkles className="h-3 w-3" />
                  {mergedCount}{" "}
                  {mergedCount === 1
                    ? "campo enriquecido"
                    : "campos enriquecidos"}
                </span>
              )}
              {lookupResult && lookupResult.raw_candidates.length > 0 && (
                <span className="text-[11px] text-muted-foreground">
                  • {lookupResult.raw_candidates.length}{" "}
                  {lookupResult.raw_candidates.length === 1
                    ? "candidato consultado"
                    : "candidatos consultados"}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Barra de acoes e selecao de visualizacao */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/80 pt-3">
          <div className="inline-flex rounded-lg border border-border bg-muted/60 p-0.5 text-xs font-medium">
            <button
              type="button"
              onClick={() => setActiveTab("visual")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 transition-colors ${
                activeTab === "visual"
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Table2 className="h-3.5 w-3.5" />
              Tabela MARC 21 ({record.fields.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("mrk")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 transition-colors ${
                activeTab === "mrk"
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <FileText className="h-3.5 w-3.5" />
              Texto .mrk
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="btn-secondary text-xs"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600" />
                  Copiado
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Copiar .mrk
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => void onAddToBatch()}
              disabled={isAddingToBatch}
              className="btn-secondary text-xs"
            >
              {isAddingToBatch ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Layers className="h-3.5 w-3.5 text-primary" />
              )}
              Adicionar à fila
            </button>
            <button
              type="button"
              onClick={onOpenExportSingle}
              className="btn-primary text-xs"
            >
              <Download className="h-3.5 w-3.5" />
              Exportar
            </button>
          </div>
        </div>
      </div>

      {/* Corpo do revisor */}
      {activeTab === "visual" ? (
        <div className="divide-y divide-border">
          {/* Linha do Leader */}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50/80 px-5 py-2.5 text-xs">
            <div className="flex items-center gap-3">
              <span className="marc-mono w-10 rounded bg-slate-200/80 px-1.5 py-0.5 text-center font-bold text-slate-800">
                LDR
              </span>
              <span className="marc-mono text-slate-700">{record.leader}</span>
            </div>
            <span className="text-[11px] text-muted-foreground">
              UTF-8 (Leader[9] = &lsquo;{record.leader[9] ?? "a"}&rsquo;) •{" "}
              {buildSourceSummary(provenance)}
            </span>
          </div>

          {/* Lista de campos MARC */}
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-muted/40 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <th className="w-20 px-4 py-2.5">Tag</th>
                  <th className="w-16 px-2 py-2.5 text-center">Ind.</th>
                  <th className="px-3 py-2.5">Conteúdo e Subcampos</th>
                  <th className="w-44 px-3 py-2.5">Origem / Alternativas</th>
                  <th className="w-20 px-3 py-2.5 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {record.fields.map((field) => {
                  const prov = provenanceByFieldId.get(field.id);
                  const sourceMeta = prov ? getSourceMeta(prov.source_id) : null;
                  const alternatives = prov?.alternatives ?? [];
                  const isExpanded = expandedAltFieldId === field.id;
                  const isEditing = editingFieldId === field.id;

                  return (
                    <tr
                      key={field.id}
                      className="group align-top transition-colors hover:bg-muted/25"
                    >
                      {/* Tag + legenda */}
                      <td className="px-4 py-3">
                        <div className="marc-mono inline-block rounded bg-slate-100 px-2 py-0.5 font-bold text-slate-900">
                          {field.tag}
                        </div>
                        <p
                          className="mt-1 max-w-[140px] truncate text-[10px] text-muted-foreground"
                          title={getTagLabel(field.tag)}
                        >
                          {getTagLabel(field.tag)}
                        </p>
                      </td>

                      {/* Indicadores */}
                      <td className="px-2 py-3 text-center">
                        {field.isControl ? (
                          <span className="text-[11px] text-muted-foreground">
                            —
                          </span>
                        ) : isEditing ? (
                          <div className="flex items-center justify-center gap-1">
                            <input
                              aria-label="Indicador 1"
                              value={editInd1}
                              maxLength={1}
                              onChange={(e) => setEditInd1(e.target.value)}
                              className="marc-mono w-6 rounded border border-input bg-white py-0.5 text-center text-xs"
                            />
                            <input
                              aria-label="Indicador 2"
                              value={editInd2}
                              maxLength={1}
                              onChange={(e) => setEditInd2(e.target.value)}
                              className="marc-mono w-6 rounded border border-input bg-white py-0.5 text-center text-xs"
                            />
                          </div>
                        ) : (
                          <span className="marc-mono inline-flex gap-0.5 rounded bg-slate-50 px-1.5 py-0.5 text-slate-700">
                            <span>
                              {field.ind1 === " " ? "_" : field.ind1}
                            </span>
                            <span>
                              {field.ind2 === " " ? "_" : field.ind2}
                            </span>
                          </span>
                        )}
                      </td>

                      {/* Conteudo + painel de alternativas */}
                      <td className="px-3 py-3">
                        {isEditing ? (
                          <div className="space-y-2">
                            <input
                              type="text"
                              value={editValue}
                              onChange={(e) => setEditValue(e.target.value)}
                              className="input-field marc-mono py-1.5 text-xs"
                            />
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => saveEditField(field.id)}
                                className="btn-primary px-2.5 py-1 text-xs"
                              >
                                <Save className="h-3.5 w-3.5" />
                                Salvar campo
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingFieldId(null)}
                                className="btn-ghost px-2 py-1 text-xs"
                              >
                                <X className="h-3.5 w-3.5" />
                                Cancelar
                              </button>
                            </div>
                          </div>
                        ) : field.isControl ? (
                          <span className="marc-mono break-all text-slate-800">
                            {field.controlValue}
                          </span>
                        ) : (
                          <div className="marc-mono flex flex-wrap items-baseline gap-x-2 gap-y-1 leading-relaxed text-slate-800">
                            {field.subfields.map((sf, idx) => (
                              <span key={`${field.id}-${sf.code}-${idx}`}>
                                <span className="mr-0.5 font-bold text-emerald-700">
                                  ${sf.code}
                                </span>
                                <span className="break-words">{sf.value}</span>
                              </span>
                            ))}
                          </div>
                        )}

                        {/* Painel expandido de alternativas em 1 clique */}
                        {isExpanded && alternatives.length > 0 && (
                          <div className="mt-2.5 space-y-1.5 rounded-lg border border-amber-200 bg-amber-50/70 p-2.5">
                            <p className="text-[11px] font-semibold text-amber-900">
                              Alternativas encontradas em outras bases (clique
                              para substituir):
                            </p>
                            {alternatives.map((alt, idx) => (
                              <button
                                key={`${field.id}-alt-${idx}`}
                                type="button"
                                onClick={() =>
                                  handleSelectAlternative(field, alt)
                                }
                                className="flex w-full items-start justify-between gap-2 rounded-md border border-amber-200/80 bg-white px-2.5 py-1.5 text-left transition-colors hover:border-emerald-400 hover:bg-emerald-50/60"
                              >
                                <span className="marc-mono break-words text-[11px] text-slate-800">
                                  {alt}
                                </span>
                                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800">
                                  <ArrowLeftRight className="h-3 w-3" />
                                  Usar
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </td>

                      {/* Coluna de procedencia */}
                      <td className="px-3 py-3">
                        <div className="flex flex-col items-start gap-1">
                          {sourceMeta ? (
                            <span
                              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${sourceMeta.badgeClass}`}
                              title={`Origem: ${sourceMeta.label}`}
                            >
                              {sourceMeta.shortLabel}
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] text-slate-600">
                              Base principal
                            </span>
                          )}

                          {prov?.is_merged && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-medium text-emerald-800">
                              <Sparkles className="h-2.5 w-2.5" />
                              Enriquecido
                            </span>
                          )}

                          {alternatives.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedAltFieldId((prev) =>
                                  prev === field.id ? null : field.id,
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900 transition-colors hover:bg-amber-100"
                            >
                              {alternatives.length}{" "}
                              {alternatives.length === 1
                                ? "alternativa"
                                : "alternativas"}
                              {isExpanded ? (
                                <ChevronUp className="h-3 w-3" />
                              ) : (
                                <ChevronDown className="h-3 w-3" />
                              )}
                            </button>
                          )}
                        </div>
                      </td>

                      {/* Acoes do campo */}
                      <td className="px-3 py-3 text-right">
                        <div className="inline-flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => beginEditField(field)}
                            className="btn-ghost p-1"
                            title="Editar campo manualmente"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteField(field.id)}
                            className="btn-ghost p-1 hover:text-red-600"
                            title="Remover campo do registro"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Adicionar novo campo MARC manualmente */}
          <div className="bg-muted/20 px-5 py-3">
            {!isAddingField ? (
              <button
                type="button"
                onClick={() => setIsAddingField(true)}
                className="btn-ghost text-xs text-primary hover:text-emerald-800"
              >
                <Plus className="h-3.5 w-3.5" />
                Adicionar campo MARC 21 manualmente
              </button>
            ) : (
              <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-white p-3">
                <div className="w-20">
                  <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                    Tag
                  </label>
                  <input
                    type="text"
                    maxLength={3}
                    value={newTag}
                    onChange={(e) => setNewTag(e.target.value)}
                    placeholder="500"
                    className="input-field marc-mono py-1.5 text-xs"
                  />
                </div>
                {!isControlTag(newTag) && (
                  <>
                    <div className="w-12">
                      <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                        Ind1
                      </label>
                      <input
                        type="text"
                        maxLength={1}
                        value={newInd1}
                        onChange={(e) => setNewInd1(e.target.value)}
                        className="input-field marc-mono py-1.5 text-center text-xs"
                      />
                    </div>
                    <div className="w-12">
                      <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                        Ind2
                      </label>
                      <input
                        type="text"
                        maxLength={1}
                        value={newInd2}
                        onChange={(e) => setNewInd2(e.target.value)}
                        className="input-field marc-mono py-1.5 text-center text-xs"
                      />
                    </div>
                  </>
                )}
                <div className="min-w-[220px] flex-1">
                  <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                    Conteúdo ({isControlTag(newTag) ? "valor" : "subcampos $a..."})
                  </label>
                  <input
                    type="text"
                    value={newValue}
                    onChange={(e) => setNewValue(e.target.value)}
                    placeholder="$aNota bibliográfica."
                    className="input-field marc-mono py-1.5 text-xs"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleAddCustomField}
                    disabled={!/^[0-9]{3}$/.test(newTag.trim())}
                    className="btn-primary py-1.5 text-xs"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Incluir
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsAddingField(false)}
                    className="btn-ghost py-1.5 text-xs"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Aba de visualizacao/edicao textual .mrk (MarcEdit) */
        <div className="space-y-3 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              Formato textual legível estilo MarcEdit (UTF-8). Edições aplicadas
              aqui atualizam automaticamente a tabela visual.
            </p>
            {mrkDirty && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleApplyMrkDraft}
                  className="btn-primary py-1.5 text-xs"
                >
                  <Save className="h-3.5 w-3.5" />
                  Aplicar alterações
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMrkDraft(mrkSerialized);
                    setMrkDirty(false);
                  }}
                  className="btn-ghost py-1.5 text-xs"
                >
                  Descartar
                </button>
              </div>
            )}
          </div>
          <textarea
            aria-label="Registro MARC 21 em formato .mrk"
            value={mrkDraft}
            onChange={(e) => {
              setMrkDraft(e.target.value);
              setMrkDirty(true);
            }}
            rows={16}
            spellCheck={false}
            className="input-field marc-mono w-full resize-y bg-slate-950 p-4 text-xs leading-6 text-emerald-200 focus:border-emerald-500"
          />
        </div>
      )}
    </section>
  );
}
