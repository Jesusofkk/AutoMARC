// Validacao, normalizacao, conversao bidirecional e formatacao de ISBN-10 / ISBN-13
// para uso no navegador (desktop Tauri e camera movel).
// Segue a Arquitetura Secao 4.1: modulo 10 (ISBN-13), modulo 11 (ISBN-10),
// conversao 978 <-> ISBN-10 e descarte opcional de EANs que nao sao de livro.

import type { IsbnPayload } from "../types";

export interface NormalizeIsbnOptions {
  /**
   * Quando true, aceita codigos EAN-13 validos que nao comecam com 978 ou 979
   * (ex.: etiquetas internas de livraria). Padrao: false.
   */
  allowNonBookEan?: boolean;
}

export interface NormalizedIsbn {
  /** Valor bruto recebido (sem espacos nas pontas). */
  raw: string;
  /** Digitos limpos de entrada (10 ou 13 caracteres). */
  cleaned: string;
  /** ISBN-13 normalizado (ou EAN-13 quando allowNonBookEan=true). */
  isbn13: string;
  /** Equivalente ISBN-10 (disponivel para prefixo 978 ou entrada ISBN-10). */
  isbn10: string | null;
  /** ISBN-13 formatado com hifens para leitura humana. */
  formatted13: string;
  /** ISBN-10 formatado com hifens para leitura humana (quando aplicavel). */
  formatted10: string | null;
  /** Tipo detectado na entrada. */
  kind: "isbn13" | "isbn10" | "ean13";
  /** Indica se possui prefixo oficial de livro (978 ou 979). */
  isBookPrefix: boolean;
}

export interface IsbnValidationResult {
  valid: boolean;
  normalized: NormalizedIsbn | null;
  error: string | null;
}

/**
 * Remove hifens, espacos e caracteres separadores, mantendo apenas digitos e 'X' maiusculo.
 */
export function stripIsbn(raw: string): string {
  return raw.toUpperCase().replace(/[^0-9X]/g, "");
}

/**
 * Calcula o digito verificador modulo 10 de um prefixo de 12 digitos (EAN-13 / ISBN-13).
 */
export function computeIsbn13CheckDigit(first12Digits: string): string | null {
  if (!/^\d{12}$/.test(first12Digits)) {
    return null;
  }
  let sum = 0;
  for (let i = 0; i < 12; i += 1) {
    const digit = first12Digits.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return String(check);
}

/**
 * Calcula o digito verificador modulo 11 de um prefixo de 9 digitos (ISBN-10).
 */
export function computeIsbn10CheckDigit(first9Digits: string): string | null {
  if (!/^\d{9}$/.test(first9Digits)) {
    return null;
  }
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    const digit = first9Digits.charCodeAt(i) - 48;
    sum += digit * (10 - i);
  }
  const remainder = 11 - (sum % 11);
  if (remainder === 10) {
    return "X";
  }
  if (remainder === 11) {
    return "0";
  }
  return String(remainder);
}

/**
 * Valida ISBN-10 pelo algoritmo estrito de modulo 11.
 */
export function isValidIsbn10(raw: string): boolean {
  const cleaned = stripIsbn(raw);
  if (!/^\d{9}[\dX]$/.test(cleaned)) {
    return false;
  }
  const expected = computeIsbn10CheckDigit(cleaned.slice(0, 9));
  return expected === cleaned[9];
}

/**
 * Valida EAN-13 pelo algoritmo estrito de modulo 10 (independente do prefixo).
 */
export function isValidEan13(raw: string): boolean {
  const cleaned = stripIsbn(raw);
  if (!/^\d{13}$/.test(cleaned)) {
    return false;
  }
  const expected = computeIsbn13CheckDigit(cleaned.slice(0, 12));
  return expected === cleaned[12];
}

/**
 * Verifica se o codigo de 13 digitos tem prefixo oficial de livro (978 ou 979).
 */
export function hasBookPrefix(isbn13: string): boolean {
  const cleaned = stripIsbn(isbn13);
  return cleaned.startsWith("978") || cleaned.startsWith("979");
}

/**
 * Valida ISBN-13 (13 digitos, digito verificador modulo 10 e prefixo 978/979).
 */
export function isValidIsbn13(raw: string): boolean {
  const cleaned = stripIsbn(raw);
  return isValidEan13(cleaned) && hasBookPrefix(cleaned);
}

/**
 * Converte um ISBN-10 valido para seu equivalente ISBN-13 (prefixo 978).
 */
export function isbn10To13(rawIsbn10: string): string | null {
  const cleaned = stripIsbn(rawIsbn10);
  if (!isValidIsbn10(cleaned)) {
    return null;
  }
  const body = `978${cleaned.slice(0, 9)}`;
  const check = computeIsbn13CheckDigit(body);
  return check ? `${body}${check}` : null;
}

/**
 * Converte um ISBN-13 valido de prefixo 978 para seu equivalente ISBN-10.
 * Prefixos 979 nao possuem representacao ISBN-10 e retornam null.
 */
export function isbn13To10(rawIsbn13: string): string | null {
  const cleaned = stripIsbn(rawIsbn13);
  if (!isValidIsbn13(cleaned) || !cleaned.startsWith("978")) {
    return null;
  }
  const core = cleaned.slice(3, 12);
  const check = computeIsbn10CheckDigit(core);
  return check ? `${core}${check}` : null;
}

/**
 * Formata um ISBN-13 (ou EAN-13) com hifens para exibicao legivel na interface.
 * Trata explicitamente os grupos brasileiros 85 e 65, alem do agrupamento padrao.
 */
export function formatIsbn13(rawIsbn13: string): string {
  const cleaned = stripIsbn(rawIsbn13);
  if (!/^\d{13}$/.test(cleaned)) {
    return rawIsbn13.trim();
  }

  const prefix = cleaned.slice(0, 3);
  const rest = cleaned.slice(3);

  // Brasil: grupos de registro 85 (historico) e 65 (atual desde 2020)
  if ((prefix === "978" || prefix === "979") && (rest.startsWith("85") || rest.startsWith("65"))) {
    return `${prefix}-${rest.slice(0, 2)}-${rest.slice(2, 6)}-${rest.slice(6, 9)}-${rest.slice(9)}`;
  }

  // Lingua inglesa (0 ou 1) ou agrupamento legivel generico
  if (prefix === "978" || prefix === "979") {
    return `${prefix}-${rest.slice(0, 1)}-${rest.slice(1, 5)}-${rest.slice(5, 9)}-${rest.slice(9)}`;
  }

  return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 7)}-${cleaned.slice(7, 12)}-${cleaned.slice(12)}`;
}

/**
 * Formata um ISBN-10 com hifens para exibicao legivel na interface.
 */
export function formatIsbn10(rawIsbn10: string): string {
  const cleaned = stripIsbn(rawIsbn10);
  if (!/^\d{9}[\dX]$/.test(cleaned)) {
    return rawIsbn10.trim();
  }

  if (cleaned.startsWith("85") || cleaned.startsWith("65")) {
    return `${cleaned.slice(0, 2)}-${cleaned.slice(2, 6)}-${cleaned.slice(6, 9)}-${cleaned.slice(9)}`;
  }

  return `${cleaned.slice(0, 1)}-${cleaned.slice(1, 5)}-${cleaned.slice(5, 9)}-${cleaned.slice(9)}`;
}

/**
 * Normaliza uma string de entrada (ISBN-10, ISBN-13 ou EAN-13) retornando
 * todas as formas equivalentes para consulta paralela nas bases bibliograficas.
 */
export function normalizeIsbn(
  raw: string,
  options: NormalizeIsbnOptions = {},
): NormalizedIsbn | null {
  const trimmed = raw.trim();
  const cleaned = stripIsbn(trimmed);

  if (cleaned.length === 10 && isValidIsbn10(cleaned)) {
    const isbn13 = isbn10To13(cleaned);
    if (!isbn13) {
      return null;
    }
    return {
      raw: trimmed,
      cleaned,
      isbn13,
      isbn10: cleaned,
      formatted13: formatIsbn13(isbn13),
      formatted10: formatIsbn10(cleaned),
      kind: "isbn10",
      isBookPrefix: true,
    };
  }

  if (cleaned.length === 13 && isValidEan13(cleaned)) {
    const bookPrefix = hasBookPrefix(cleaned);
    if (!bookPrefix && !options.allowNonBookEan) {
      return null;
    }
    const isbn10 = bookPrefix ? isbn13To10(cleaned) : null;
    return {
      raw: trimmed,
      cleaned,
      isbn13: cleaned,
      isbn10,
      formatted13: formatIsbn13(cleaned),
      formatted10: isbn10 ? formatIsbn10(isbn10) : null,
      kind: bookPrefix ? "isbn13" : "ean13",
      isBookPrefix: bookPrefix,
    };
  }

  return null;
}

/**
 * Converte um codigo lido em IsbnPayload (contrato de packages/rtc-barcode/src/types.ts).
 */
export function toIsbnPayload(
  raw: string,
  options: NormalizeIsbnOptions = {},
): IsbnPayload | null {
  const normalized = normalizeIsbn(raw, options);
  if (!normalized) {
    return null;
  }

  const payload: IsbnPayload = {
    isbn: normalized.isbn13,
    normalized_isbn13: normalized.isbn13,
  };
  if (normalized.isbn10) {
    payload.normalized_isbn10 = normalized.isbn10;
  }
  return payload;
}

/**
 * Valida a entrada do usuario na interface, fornecendo mensagens claras em portugues do Brasil.
 */
export function validateIsbnInput(
  raw: string,
  options: NormalizeIsbnOptions = {},
): IsbnValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      normalized: null,
      error: "Informe um código ISBN-10 ou ISBN-13.",
    };
  }

  const cleaned = stripIsbn(trimmed);
  if (cleaned.length !== 10 && cleaned.length !== 13) {
    return {
      valid: false,
      normalized: null,
      error: `O ISBN deve conter 10 ou 13 dígitos (informados: ${cleaned.length}).`,
    };
  }

  if (cleaned.length === 10) {
    if (!/^\d{9}[\dX]$/.test(cleaned)) {
      return {
        valid: false,
        normalized: null,
        error: "ISBN-10 inválido: apenas o último caractere pode ser 'X'.",
      };
    }
    if (!isValidIsbn10(cleaned)) {
      return {
        valid: false,
        normalized: null,
        error: "Dígito verificador inválido para ISBN-10 (módulo 11).",
      };
    }
  } else {
    if (!/^\d{13}$/.test(cleaned)) {
      return {
        valid: false,
        normalized: null,
        error: "ISBN-13 inválido: deve conter exatamente 13 dígitos numéricos.",
      };
    }
    if (!isValidEan13(cleaned)) {
      return {
        valid: false,
        normalized: null,
        error: "Dígito verificador inválido para ISBN-13 (módulo 10).",
      };
    }
    if (!hasBookPrefix(cleaned) && !options.allowNonBookEan) {
      return {
        valid: false,
        normalized: null,
        error:
          "Código EAN-13 não possui prefixo de livro (978 ou 979). Ative o modo EAN alternativo se desejar consultá-lo.",
      };
    }
  }

  const normalized = normalizeIsbn(trimmed, options);
  if (!normalized) {
    return {
      valid: false,
      normalized: null,
      error: "Não foi possível normalizar o ISBN informado.",
    };
  }

  return {
    valid: true,
    normalized,
    error: null,
  };
}
