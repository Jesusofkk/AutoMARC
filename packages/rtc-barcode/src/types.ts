// Contratos da API local (sidecar FastAPI) e mensagens WebRTC/WS.
// Tipos TS correspondentes aos modelos Pydantic de backend/app/models.py.

// ---- API local (sidecar FastAPI) ------------------------------------------

export type Locale = "pt-BR";

export interface HealthResponse {
  status: string;
  version: string;
  modules: Record<string, boolean>;
}

export interface EncodingDetection {
  leader_position_9: string;
  encoding: "utf-8" | "marc-8" | "iso-8859-1" | "unknown";
}

export interface CatalogLookupRequest {
  isbn?: string;
  title?: string;
  author?: string;
  sources?: string[];
}

export interface MarcFieldProvenance {
  tag: string;
  source_id: string;
  is_merged: boolean;
  alternatives: string[];
}

export interface CatalogLookupResponse {
  merged_record_mrk: string;
  marc_fields_with_provenance: MarcFieldProvenance[];
  raw_candidates: unknown[];
  cover_url: string | null;
}

export interface BatchItemRequest {
  record_json: unknown;
  isbn: string;
  title: string;
  source_summary: string;
}

export interface BatchItemResponse {
  item_id: string;
  batch_count: number;
}

export interface BatchExportRequest {
  item_ids: string[];
  format: "mrc" | "xml" | "mrk";
}

// ---- Sinalizacao WebRTC / WebSocket (signaling worker) --------------------

export type SignalingMessageType =
  | "join"
  | "joined"
  | "offer"
  | "answer"
  | "ice-candidate"
  | "isbn"
  | "photo"
  | "error";

export interface SignalingMessage {
  type: SignalingMessageType;
  session_id: string;
  payload: unknown;
  to?: string;
}

export interface JoinPayload {
  session_id: string;
  role: "desktop" | "mobile";
}

export interface IsbnPayload {
  isbn: string;
  normalized_isbn10?: string;
  normalized_isbn13?: string;
}

export interface PhotoPayload {
  image_url: string;
  width: number;
  height: number;
}
