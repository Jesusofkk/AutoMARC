// Utilitarios de leitura, edicao, troca de alternativas e serializacao de registros MARC 21
// no formato textual MarcEdit (.mrk) e JSON compativel com pymarc.

import type { MarcFieldProvenance } from "./contracts";

export interface MarcSubfield {
  code: string;
  value: string;
}

export interface ParsedMarcField {
  id: string;
  tag: string;
  isControl: boolean;
  ind1: string;
  ind2: string;
  /** Preenchido em LDR e campos de controle (001-009). */
  controlValue: string;
  /** Preenchido em campos de dados (010-999). */
  subfields: MarcSubfield[];
}

export interface ParsedMarcRecord {
  leader: string;
  fields: ParsedMarcField[];
}

export interface BookSummary {
  title: string;
  author: string;
  isbn: string;
  publisher: string;
  year: string;
  classification: string;
}

export interface SourceCatalogMeta {
  id: string;
  label: string;
  shortLabel: string;
  badgeClass: string;
  /** Fontes cuja implementacao de backend ainda nao existe (Onda 3) ficam desabilitadas na UI. */
  enabled: boolean;
}

export const CATALOG_SOURCES: SourceCatalogMeta[] = [
  {
    id: "bn_br",
    label: "Biblioteca Nacional (BN)",
    shortLabel: "BN",
    badgeClass: "bg-emerald-50 text-emerald-800 border-emerald-200",
    enabled: false,
  },
  {
    id: "usp_dedalus",
    label: "USP / Dedalus",
    shortLabel: "USP",
    badgeClass: "bg-teal-50 text-teal-800 border-teal-200",
    enabled: false,
  },
  {
    id: "pergamum",
    label: "Rede Pergamum",
    shortLabel: "Pergamum",
    badgeClass: "bg-cyan-50 text-cyan-800 border-cyan-200",
    enabled: false,
  },
  {
    id: "loc_sru",
    label: "Library of Congress (SRU)",
    shortLabel: "LoC",
    badgeClass: "bg-indigo-50 text-indigo-800 border-indigo-200",
    enabled: true,
  },
  {
    id: "cbl",
    label: "CBL / BrasilAPI",
    shortLabel: "CBL",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
    enabled: true,
  },
  {
    id: "openlibrary",
    label: "Open Library",
    shortLabel: "Open Library",
    badgeClass: "bg-sky-50 text-sky-800 border-sky-200",
    enabled: true,
  },
  {
    id: "google_books",
    label: "Google Books",
    shortLabel: "Google Books",
    badgeClass: "bg-violet-50 text-violet-800 border-violet-200",
    enabled: true,
  },
];

const SOURCE_MAP = new Map<string, SourceCatalogMeta>(
  CATALOG_SOURCES.map((src) => [src.id, src]),
);

export const MARC_TAG_LABELS: Record<string, string> = {
  LDR: "Líder do registro (Leader)",
  "001": "Número de controle",
  "003": "Identificador do número de controle",
  "005": "Data e hora da última transação",
  "008": "Dados de comprimento fixo",
  "020": "ISBN",
  "040": "Fonte de catalogação",
  "041": "Código de idioma",
  "050": "Classificação Library of Congress (LCC)",
  "080": "Classificação Decimal Universal (CDU)",
  "082": "Classificação Decimal de Dewey (CDD)",
  "100": "Entrada principal — Autor pessoal",
  "110": "Entrada principal — Entidade coletiva",
  "245": "Título e indicação de responsabilidade",
  "246": "Forma variante do título",
  "250": "Indicação de edição",
  "260": "Publicação, distribuição (AACR2)",
  "264": "Produção, publicação, distribuição (RDA)",
  "300": "Descrição física",
  "336": "Tipo de conteúdo (RDA)",
  "337": "Tipo de mídia (RDA)",
  "338": "Tipo de suporte (RDA)",
  "490": "Indicação de série",
  "500": "Nota geral",
  "504": "Nota de bibliografia",
  "520": "Resumo / Sinopse",
  "650": "Assunto — Termo tópico",
  "651": "Assunto — Nome geográfico",
  "700": "Entrada secundária — Nome pessoal",
  "710": "Entrada secundária — Entidade coletiva",
  "856": "Localização e acesso eletrônico",
};

const DEFAULT_LEADER = "00000nam a2200000 a 4500";

export function getSourceMeta(sourceId: string): SourceCatalogMeta {
  const normalized = sourceId.trim().toLowerCase();
  const known = SOURCE_MAP.get(normalized);
  if (known) {
    return known;
  }
  return {
    id: sourceId,
    label: sourceId || "Desconhecida",
    shortLabel: sourceId || "Outro",
    badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
  };
}

export function getTagLabel(tag: string): string {
  return MARC_TAG_LABELS[tag.toUpperCase()] ?? `Campo MARC ${tag}`;
}

export function isControlTag(tag: string): boolean {
  const upper = tag.toUpperCase();
  if (upper === "LDR") {
    return true;
  }
  return /^00\d$/.test(upper);
}

/**
 * Converte a porcao de subcampos estilo "$aTitulo /$cAutor" em lista estruturada.
 */
export function parseSubfields(rawSubfields: string): MarcSubfield[] {
  const result: MarcSubfield[] = [];
  const pattern = /\$([a-z0-9])([^$]*)/gi;
  let match: RegExpExecArray | null = pattern.exec(rawSubfields);

  while (match !== null) {
    result.push({
      code: match[1].toLowerCase(),
      value: match[2],
    });
    match = pattern.exec(rawSubfields);
  }

  if (result.length === 0 && rawSubfields.trim().length > 0) {
    result.push({ code: "a", value: rawSubfields.trim() });
  }

  return result;
}

/**
 * Faz o parse de uma string no formato MarcEdit (.mrk) para estrutura editavel.
 */
export function parseMrkRecord(mrk: string): ParsedMarcRecord {
  const lines = mrk.replace(/\r\n/g, "\n").split("\n");
  let leader = DEFAULT_LEADER;
  const fields: ParsedMarcField[] = [];
  let counter = 0;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      continue;
    }

    // Formato MarcEdit: =TAG  <conteudo>
    const match = line.match(/^=([A-Za-z0-9]{3})\s{2}(.*)$/);
    if (!match) {
      continue;
    }

    const tag = match[1].toUpperCase();
    const rest = match[2];

    if (tag === "LDR") {
      leader = rest || DEFAULT_LEADER;
      continue;
    }

    counter += 1;
    const id = `f-${counter}-${tag}`;

    if (isControlTag(tag)) {
      fields.push({
        id,
        tag,
        isControl: true,
        ind1: " ",
        ind2: " ",
        controlValue: rest,
        subfields: [],
      });
      continue;
    }

    const ind1 = rest.length >= 1 && rest[0] !== "\\" ? rest[0] : " ";
    const ind2 = rest.length >= 2 && rest[1] !== "\\" ? rest[1] : " ";
    const subfieldText = rest.length > 2 ? rest.slice(2) : "";

    fields.push({
      id,
      tag,
      isControl: false,
      ind1,
      ind2,
      controlValue: "",
      subfields: parseSubfields(subfieldText),
    });
  }

  return { leader, fields };
}

/**
 * Formata um campo MARC unico no formato legivel de linha (sem o prefixo =TAG).
 */
export function formatFieldValue(field: ParsedMarcField): string {
  if (field.isControl) {
    return field.controlValue;
  }
  const i1 = field.ind1 === " " || field.ind1 === "" ? "\\" : field.ind1;
  const i2 = field.ind2 === " " || field.ind2 === "" ? "\\" : field.ind2;
  const subfields = field.subfields
    .map((sf) => `$${sf.code}${sf.value}`)
    .join("");
  return `${i1}${i2}${subfields}`;
}

/**
 * Serializa ParsedMarcRecord de volta para o formato MarcEdit (.mrk).
 */
export function serializeMrkRecord(record: ParsedMarcRecord): string {
  const lines: string[] = [`=LDR  ${record.leader || DEFAULT_LEADER}`];

  for (const field of record.fields) {
    if (field.isControl) {
      lines.push(`=${field.tag}  ${field.controlValue}`);
    } else {
      lines.push(`=${field.tag}  ${formatFieldValue(field)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Aplica uma string alternativa (proveniente de MarcFieldProvenance.alternatives)
 * a um campo existente, preservando a estrutura de indicadores e subcampos.
 */
export function applyAlternativeToField(
  field: ParsedMarcField,
  alternativeValue: string,
): ParsedMarcField {
  const trimmed = alternativeValue.trim();

  if (field.isControl) {
    return { ...field, controlValue: trimmed };
  }

  // Caso a alternativa venha como linha completa "=245  10$a..."
  const fullLineMatch = trimmed.match(/^=[A-Za-z0-9]{3}\s{2}(.*)$/);
  const body = fullLineMatch ? fullLineMatch[1] : trimmed;

  // Caso venha com indicadores + subcampos ("10$a..." ou "\\$a...")
  const withIndMatch = body.match(/^([0-9\\ ])([0-9\\ ])(\$.*)$/);
  if (withIndMatch) {
    return {
      ...field,
      ind1: withIndMatch[1] === "\\" ? " " : withIndMatch[1],
      ind2: withIndMatch[2] === "\\" ? " " : withIndMatch[2],
      subfields: parseSubfields(withIndMatch[3]),
    };
  }

  // Caso venha diretamente com subcampos ("$a...$b...")
  if (body.includes("$")) {
    return {
      ...field,
      subfields: parseSubfields(body),
    };
  }

  // Caso seja texto simples, substitui o primeiro subcampo $a
  if (field.subfields.length > 0) {
    const updated = field.subfields.map((sf, index) =>
      index === 0 ? { ...sf, value: trimmed } : sf,
    );
    return { ...field, subfields: updated };
  }

  return {
    ...field,
    subfields: [{ code: "a", value: trimmed }],
  };
}

/**
 * Converte ParsedMarcRecord para representacao JSON padrao do pymarc (MARC-in-JSON)
 * esperada pelo campo record_json de POST /batch/items.
 */
export function toPymarcJson(record: ParsedMarcRecord): {
  leader: string;
  fields: Array<Record<string, unknown>>;
} {
  // Garante Leader[9] = 'a' (UTF-8) conforme regra de encoding MARC
  const baseLeader = (record.leader || DEFAULT_LEADER).padEnd(24, " ").slice(0, 24);
  const utf8Leader = `${baseLeader.slice(0, 9)}a${baseLeader.slice(10)}`;

  const fields = record.fields.map((field) => {
    if (field.isControl) {
      return { [field.tag]: field.controlValue };
    }
    return {
      [field.tag]: {
        ind1: field.ind1 || " ",
        ind2: field.ind2 || " ",
        subfields: field.subfields.map((sf) => ({ [sf.code]: sf.value })),
      },
    };
  });

  return {
    leader: utf8Leader,
    fields,
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Gera uma visualizacao MARCXML valida (LoC schema) a partir do registro em memoria.
 */
export function serializeMarcXmlPreview(record: ParsedMarcRecord): string {
  const baseLeader = (record.leader || DEFAULT_LEADER).padEnd(24, " ").slice(0, 24);
  const utf8Leader = `${baseLeader.slice(0, 9)}a${baseLeader.slice(10)}`;

  const chunks: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<collection xmlns="http://www.loc.gov/MARC21/slim">',
    "  <record>",
    `    <leader>${escapeXml(utf8Leader)}</leader>`,
  ];

  for (const field of record.fields) {
    if (field.isControl) {
      chunks.push(
        `    <controlfield tag="${escapeXml(field.tag)}">${escapeXml(field.controlValue)}</controlfield>`,
      );
    } else {
      const i1 = escapeXml(field.ind1 || " ");
      const i2 = escapeXml(field.ind2 || " ");
      chunks.push(
        `    <datafield tag="${escapeXml(field.tag)}" ind1="${i1}" ind2="${i2}">`,
      );
      for (const sf of field.subfields) {
        chunks.push(
          `      <subfield code="${escapeXml(sf.code)}">${escapeXml(sf.value)}</subfield>`,
        );
      }
      chunks.push("    </datafield>");
    }
  }

  chunks.push("  </record>", "</collection>");
  return `${chunks.join("\n")}\n`;
}

/**
 * Extrai metadados resumidos do registro MARC 21 para cabecalho e fila em lote.
 */
export function extractBookSummary(record: ParsedMarcRecord): BookSummary {
  const findField = (tag: string) => record.fields.find((f) => f.tag === tag);
  const getSub = (field: ParsedMarcField | undefined, code: string) =>
    field?.subfields.find((sf) => sf.code === code)?.value.trim() ?? "";

  const f245 = findField("245");
  const titleParts = [getSub(f245, "a"), getSub(f245, "b")].filter(Boolean);
  const title =
    titleParts
      .join(" ")
      .replace(/\s*[/;:]\s*$/, "")
      .trim() || "Registro sem título";

  const f100 = findField("100") ?? findField("110") ?? findField("700");
  const author =
    getSub(f100, "a").replace(/,\s*$/, "") ||
    getSub(f245, "c").replace(/\.\s*$/, "") ||
    "Autor não informado";

  const f020 = findField("020");
  const isbn = getSub(f020, "a").split(/\s+/)[0] ?? "";

  const fPub = findField("264") ?? findField("260");
  const publisher = getSub(fPub, "b").replace(/,\s*$/, "");
  const year = getSub(fPub, "c").replace(/[^\d]/g, "").slice(0, 4);

  const fClass = findField("082") ?? findField("080") ?? findField("050");
  const classification = getSub(fClass, "a");

  return {
    title,
    author,
    isbn,
    publisher,
    year,
    classification,
  };
}

/**
 * Monta resumo legivel das fontes que contribuiram para o registro mesclado.
 */
export function buildSourceSummary(provenance: MarcFieldProvenance[]): string {
  const uniqueIds = Array.from(
    new Set(provenance.map((item) => item.source_id).filter(Boolean)),
  );
  if (uniqueIds.length === 0) {
    return "Catalogação manual";
  }
  return uniqueIds.map((id) => getSourceMeta(id).shortLabel).join(" + ");
}
