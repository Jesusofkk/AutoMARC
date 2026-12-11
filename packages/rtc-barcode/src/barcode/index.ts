// Exportacoes publicas do submodulo de leitura de codigo de barras e normalizacao ISBN.

export {
  stripIsbn,
  computeIsbn13CheckDigit,
  computeIsbn10CheckDigit,
  isValidIsbn10,
  isValidEan13,
  hasBookPrefix,
  isValidIsbn13,
  isbn10To13,
  isbn13To10,
  formatIsbn13,
  formatIsbn10,
  normalizeIsbn,
  toIsbnPayload,
  validateIsbnInput,
  type NormalizeIsbnOptions,
  type NormalizedIsbn,
  type IsbnValidationResult,
} from "./isbn-ui";

export {
  loadZxingReader,
  resetZxingLoaderCache,
  decodeImageDataWithZxing,
  decodeBlobWithZxing,
  listVideoInputDevices,
  WebcamBarcodeScanner,
  type SupportedBarcodeFormat,
  type BarcodeEngineName,
  type ScannerStatus,
  type BarcodePoint,
  type BarcodePosition,
  type ZxingReadResult,
  type ZxingReaderOptions,
  type ZxingPrepareOptions,
  type ZxingReaderModule,
  type ZxingLoadOptions,
  type DecodeBarcodeOptions,
  type BarcodeDetection,
  type CameraDeviceInfo,
  type WebcamScannerOptions,
} from "./zxing-wasm";

export type { IsbnPayload } from "../types";
