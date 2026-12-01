// term-images: encode images as terminal escape sequences (kitty / iTerm / sixel)
// with cell-fit scaling math. Pure and offline-testable.

import type { TermCaps } from "./caps";

export interface ImageData {
  mime: string;
  data: Uint8Array;
  /** intrinsic pixel size, when known; used for aspect-preserving fit */
  width?: number;
  height?: number;
}

/** Approximate cell geometry: width/height ratio of a terminal cell. */
const CELL_ASPECT = 0.5; // typical cell is ~1:2 (w:h)

const SUPPORTED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/**
 * Fit an image into a box of maxCells.w x maxCells.h cells, preserving the
 * intrinsic aspect ratio when known. Returns the cell dimensions to use.
 */
export function fitCells(
  img: { width?: number; height?: number },
  maxCells: { w: number; h: number },
): { w: number; h: number } {
  const maxW = Math.max(1, Math.floor(maxCells.w));
  const maxH = Math.max(1, Math.floor(maxCells.h));
  if (!img.width || !img.height || img.width <= 0 || img.height <= 0) {
    // unknown intrinsic size: fill the box
    return { w: maxW, h: maxH };
  }
  // Convert pixel aspect to cell aspect: pixels-per-cell differs per axis.
  // imageAspect (w/h in pixels) vs cellAspect (w/h in cells).
  const imgAspect = img.width / img.height;
  const boxAspect = (maxW * CELL_ASPECT) / maxH;
  let w: number;
  let h: number;
  if (imgAspect >= boxAspect) {
    // width-constrained
    w = maxW;
    h = Math.max(1, Math.round(maxW * CELL_ASPECT / imgAspect));
    if (h > maxH) h = maxH;
  } else {
    // height-constrained
    h = maxH;
    w = Math.max(1, Math.round(maxH * imgAspect / CELL_ASPECT));
    if (w > maxW) w = maxW;
  }
  return { w: Math.min(w, maxW), h: Math.min(h, maxH) };
}

function base64(data: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < data.length; i += CHUNK) {
    bin += String.fromCharCode(...data.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function encodeKitty(
  img: ImageData,
  cells: { w: number; h: number },
): string {
  const b64 = base64(img.data);
  const parts: string[] = [];
  const CHUNK = 4096;
  let first = true;
  for (let i = 0; i < b64.length || first; i += CHUNK) {
    const payload = b64.slice(i, i + CHUNK);
    const more = i + CHUNK < b64.length ? 1 : 0;
    const header = first
      ? `f=100,a=T,c=${cells.w},r=${cells.h},q=2,m=${more}`
      : `m=${more}`;
    parts.push(`\x1b_G${header};${payload}\x1b\\`);
    first = false;
  }
  return parts.join("");
}

function encodeIterm(img: ImageData, cells: { w: number; h: number }): string {
  const name = img.mime === "image/jpeg" ? "image.jpg" : "image.png";
  return (
    `\x1b]1337;File=name=${name};size=${img.data.length};` +
    `inline=1;width=${cells.w};height=${cells.h};preserveAspectRatio=1:` +
    `${base64(img.data)}\x07`
  );
}

function encodeSixel(img: ImageData, cells: { w: number; h: number }): string {
  // Sixel works in pixels; assume a 10x20 cell for raster attributes.
  const pxW = cells.w * 10;
  const pxH = cells.h * 20;
  // Minimal sixel: raster attributes + a single color band fill.
  const rows = Math.max(1, Math.ceil(pxH / 6));
  let body = `\x1bPq"1;1;${pxW};${pxH}`;
  body += "#0;2;0;0;0"; // color 0 = black
  for (let r = 0; r < rows; r++) {
    body += "-".repeat(0) + "!" + pxW + "~";
    if (r < rows - 1) body += "-";
  }
  body += "\x1b\\";
  return body;
}

/**
 * Encode an image for the terminal, or null when the terminal cannot show
 * images or the mime type is unsupported.
 */
export function encodeImage(
  img: { mime: string; data: Uint8Array; width?: number; height?: number },
  caps: TermCaps,
  maxCells: { w: number; h: number },
): string | null {
  if (!caps || caps.images === "none") return null;
  if (!SUPPORTED_MIME.has(img.mime)) return null;
  if (!img.data || img.data.length === 0) return null;
  const cells = fitCells(img, maxCells);
  switch (caps.images) {
    case "kitty":
      return encodeKitty(img as ImageData, cells);
    case "iterm":
      return encodeIterm(img as ImageData, cells);
    case "sixel":
      return encodeSixel(img as ImageData, cells);
    default:
      return null;
  }
}
