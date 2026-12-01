/**
 * media — MIME sniffing and image metadata helpers.
 *
 * Wave-1 scope:
 *  - `detectMime` sniffs magic bytes first, then falls back to the file
 *    extension, then to a UTF-8 text heuristic.
 *  - `imageDimensions` parses PNG / JPEG / GIF / WEBP / BMP headers so the
 *    read tool can decide whether an image needs auto-resizing.
 *  - `resizeImage` enforces the 20 MiB cap and reports (via a warning) when an
 *    image would need resampling. Pure-TS resampling is out of scope for this
 *    wave, so the bytes are passed through unchanged.
 */

/** Hard cap for images handed to providers. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** Default longest-edge target used by the auto-resize decision. */
const DEFAULT_MAX_DIM = 1568;

/** Bytes inspected when guessing whether a buffer is text. */
const TEXT_SNIFF_BYTES = 512;

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'unknown';

export interface ImageDimensions {
  width: number;
  height: number;
  format: ImageFormat;
}

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  avif: 'image/avif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  text: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  jsonc: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  jsx: 'text/javascript',
  xml: 'application/xml',
  csv: 'text/csv',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'application/toml',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

function warn(message: string): void {
  // eslint-disable-next-line no-console
  console.warn(`[argonaut:media] ${message}`);
}

function extOf(path: string): string | undefined {
  if (!path) return undefined;
  const clean = path.split(/[?#]/, 1)[0] ?? '';
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

function hasBytes(data: Uint8Array, offset: number, bytes: readonly number[]): boolean {
  if (data.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (data[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function ascii(data: Uint8Array, offset: number, length: number): string {
  if (data.length < offset + length) return '';
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(data[offset + i]!);
  return out;
}

function u16be(data: Uint8Array, offset: number): number {
  return (data[offset]! << 8) | data[offset + 1]!;
}

function u16le(data: Uint8Array, offset: number): number {
  return data[offset]! | (data[offset + 1]! << 8);
}

function u24le(data: Uint8Array, offset: number): number {
  return data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16);
}

function u32be(data: Uint8Array, offset: number): number {
  return (
    ((data[offset]! << 24) | (data[offset + 1]! << 16) | (data[offset + 2]! << 8) | data[offset + 3]!) >>> 0
  );
}

function u32le(data: Uint8Array, offset: number): number {
  return (
    (data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16) | (data[offset + 3]! << 24)) >>> 0
  );
}

function i32le(data: Uint8Array, offset: number): number {
  return data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16) | (data[offset + 3]! << 24);
}

function looksLikeText(data: Uint8Array): boolean {
  const n = Math.min(data.length, TEXT_SNIFF_BYTES);
  if (n === 0) return false;
  let control = 0;
  for (let i = 0; i < n; i++) {
    const b = data[i]!;
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) control++;
  }
  if (control / n > 0.1) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, n));
    return true;
  } catch {
    return false;
  }
}

function sniffMagic(data: Uint8Array): string | undefined {
  if (data.length === 0) return undefined;

  // PNG
  if (hasBytes(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  // JPEG
  if (hasBytes(data, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  // GIF
  if (hasBytes(data, 0, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  // WEBP (RIFF....WEBP)
  if (hasBytes(data, 0, [0x52, 0x49, 0x46, 0x46]) && hasBytes(data, 8, [0x57, 0x45, 0x42, 0x50])) {
    return 'image/webp';
  }
  // WAV (RIFF....WAVE)
  if (hasBytes(data, 0, [0x52, 0x49, 0x46, 0x46]) && hasBytes(data, 8, [0x57, 0x41, 0x56, 0x45])) {
    return 'audio/wav';
  }
  // BMP
  if (hasBytes(data, 0, [0x42, 0x4d])) return 'image/bmp';
  // TIFF
  if (hasBytes(data, 0, [0x49, 0x49, 0x2a, 0x00]) || hasBytes(data, 0, [0x4d, 0x4d, 0x00, 0x2a])) {
    return 'image/tiff';
  }
  // ICO
  if (hasBytes(data, 0, [0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  // PDF
  if (hasBytes(data, 0, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  // ZIP
  if (hasBytes(data, 0, [0x50, 0x4b, 0x03, 0x04]) || hasBytes(data, 0, [0x50, 0x4b, 0x05, 0x06])) {
    return 'application/zip';
  }
  // gzip
  if (hasBytes(data, 0, [0x1f, 0x8b])) return 'application/gzip';
  // OGG
  if (hasBytes(data, 0, [0x4f, 0x67, 0x67, 0x53])) return 'audio/ogg';
  // FLAC
  if (hasBytes(data, 0, [0x66, 0x4c, 0x61, 0x43])) return 'audio/flac';
  // MP3 (ID3 tag or frame sync)
  if (hasBytes(data, 0, [0x49, 0x44, 0x33])) return 'audio/mpeg';
  if (data.length >= 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0) return 'audio/mpeg';
  // MP4 / MOV (ftyp box)
  if (hasBytes(data, 4, [0x66, 0x74, 0x79, 0x70])) {
    const brand = ascii(data, 8, 4);
    if (brand === 'qt  ') return 'video/quicktime';
    return 'video/mp4';
  }
  // WebM / Matroska
  if (hasBytes(data, 0, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';

  // SVG / XML text
  const head = ascii(data, 0, Math.min(data.length, 256)).trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'image/svg+xml';
  }

  return undefined;
}

/**
 * Determine the MIME type of a file from its magic bytes, falling back to the
 * path extension and finally to a UTF-8 text heuristic.
 */
export function detectMime(path: string, data: Uint8Array): string {
  const magic = sniffMagic(data);
  if (magic) return magic;

  const ext = extOf(path);
  if (ext && EXT_MIME[ext]) return EXT_MIME[ext];

  if (looksLikeText(data)) return 'text/plain';
  return 'application/octet-stream';
}

function parsePng(data: Uint8Array): ImageDimensions | null {
  if (data.length < 24) return null;
  if (!hasBytes(data, 12, [0x49, 0x48, 0x44, 0x52])) return null; // 'IHDR'
  const width = u32be(data, 16);
  const height = u32be(data, 20);
  if (width === 0 || height === 0) return null;
  return { width, height, format: 'png' };
}

function isSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseJpeg(data: Uint8Array): ImageDimensions | null {
  if (data.length < 4) return null;
  let offset = 2;
  while (offset + 1 < data.length) {
    if (data[offset] !== 0xff) {
      offset++;
      continue;
    }
    let marker = data[offset + 1]!;
    // Skip fill bytes.
    while (marker === 0xff) {
      offset++;
      if (offset + 1 >= data.length) return null;
      marker = data[offset + 1]!;
    }
    offset += 2;
    // Standalone markers carry no length.
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > data.length) return null;
    const length = u16be(data, offset);
    if (length < 2) return null;
    if (isSofMarker(marker)) {
      if (offset + 7 > data.length) return null;
      const height = u16be(data, offset + 3);
      const width = u16be(data, offset + 5);
      if (width === 0 || height === 0) return null;
      return { width, height, format: 'jpeg' };
    }
    offset += length;
  }
  return null;
}

function parseGif(data: Uint8Array): ImageDimensions | null {
  if (data.length < 10) return null;
  const width = u16le(data, 6);
  const height = u16le(data, 8);
  if (width === 0 || height === 0) return null;
  return { width, height, format: 'gif' };
}

function parseWebp(data: Uint8Array): ImageDimensions | null {
  // RIFF(4) + size(4) + WEBP(4) + chunk tag(4) + chunk size(4) = 20 bytes of
  // common header before any chunk payload.
  if (data.length < 20) return null;
  const chunk = ascii(data, 12, 4);
  if (chunk === 'VP8X') {
    // flags(1) + reserved(3) + canvasWidth-1(3) + canvasHeight-1(3) => 30 bytes.
    if (data.length < 30) return null;
    const width = u24le(data, 24) + 1;
    const height = u24le(data, 27) + 1;
    if (width <= 0 || height <= 0) return null;
    return { width, height, format: 'webp' };
  }
  if (chunk === 'VP8 ') {
    // frame tag(3) + start code(3) + width(2) + height(2) => 30 bytes.
    if (data.length < 30) return null;
    if (!hasBytes(data, 23, [0x9d, 0x01, 0x2a])) return null;
    const width = u16le(data, 26) & 0x3fff;
    const height = u16le(data, 28) & 0x3fff;
    if (width === 0 || height === 0) return null;
    return { width, height, format: 'webp' };
  }
  if (chunk === 'VP8L') {
    // signature(1) + packed width/height(4) => 25 bytes.
    if (data.length < 25) return null;
    if (data[20] !== 0x2f) return null;
    const bits = u32le(data, 21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    if (width <= 0 || height <= 0) return null;
    return { width, height, format: 'webp' };
  }
  return null;
}

function parseBmp(data: Uint8Array): ImageDimensions | null {
  if (data.length < 26) return null;
  const width = i32le(data, 18);
  const height = Math.abs(i32le(data, 22));
  if (width <= 0 || height <= 0) return null;
  return { width, height, format: 'bmp' };
}

/**
 * Parse intrinsic dimensions from an image header. Returns `null` when the
 * format is unsupported or the header is truncated.
 */
export function imageDimensions(data: Uint8Array): ImageDimensions | null {
  if (data.length === 0) return null;
  if (hasBytes(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return parsePng(data);
  if (hasBytes(data, 0, [0xff, 0xd8, 0xff])) return parseJpeg(data);
  if (hasBytes(data, 0, [0x47, 0x49, 0x46, 0x38])) return parseGif(data);
  if (hasBytes(data, 0, [0x52, 0x49, 0x46, 0x46]) && hasBytes(data, 8, [0x57, 0x45, 0x42, 0x50])) {
    return parseWebp(data);
  }
  if (hasBytes(data, 0, [0x42, 0x4d])) return parseBmp(data);
  return null;
}

/**
 * Decide whether an image needs resizing before being sent to a provider.
 *
 * Wave-1 does not ship a resampler, so this function:
 *  - returns the input untouched when it is already within bounds,
 *  - warns and returns the input untouched when resampling would be required,
 *  - warns and returns the input untouched when it exceeds the 20 MiB cap.
 */
export async function resizeImage(data: Uint8Array, maxDim: number = DEFAULT_MAX_DIM): Promise<Uint8Array> {
  const limit = Number.isFinite(maxDim) && maxDim > 0 ? Math.floor(maxDim) : DEFAULT_MAX_DIM;

  if (data.length === 0) return data;

  if (data.length > MAX_IMAGE_BYTES) {
    warn(
      `image is ${data.length} bytes which exceeds the ${MAX_IMAGE_BYTES} byte cap; passing through unresized`,
    );
    return data;
  }

  const dims = imageDimensions(data);
  if (!dims) return data;

  if (dims.width <= limit && dims.height <= limit) return data;

  warn(
    `image is ${dims.width}x${dims.height} (max ${limit}px); resampling unavailable in wave 1, passing through unresized`,
  );
  return data;
}
