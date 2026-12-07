import { describe, test, expect } from "bun:test";
import { encodeImage, fitCells } from "../src/tui/term/images";
import type { TermCaps } from "../src/tui/term/caps";

const png = (n: number): Uint8Array => new Uint8Array(n).fill(0x89);

const caps = (images: TermCaps["images"]): TermCaps => ({
  trueColor: true,
  color256: true,
  images,
  osc8: true,
  mouse: true,
  screenReader: false,
});

describe("fitCells", () => {
  test("fills box when intrinsic size unknown", () => {
    expect(fitCells({}, { w: 40, h: 10 })).toEqual({ w: 40, h: 10 });
  });

  test("square image in wide box is height-constrained", () => {
    // 100x100 px in a 40x10 box: imgAspect=1 < boxAspect=2 (cells ~1:2)
    // -> height-constrained: w = 10*1/0.5 = 20
    const r = fitCells({ width: 100, height: 100 }, { w: 40, h: 10 });
    expect(r.w).toBe(20);
    expect(r.h).toBe(10);
  });

  test("tall image is height-constrained", () => {
    // 100x400 px in a 40x10 box: imgAspect=0.25, boxAspect=2 -> height-constrained
    // w = 10*0.25/0.5 = 5
    const r = fitCells({ width: 100, height: 400 }, { w: 40, h: 10 });
    expect(r.w).toBe(5);
    expect(r.h).toBe(10);
  });

  test("wide image stays within box", () => {
    // 800x100 px in a 20x20 box: imgAspect=8, boxAspect=0.5 -> width-constrained
    // h = 20*0.5/8 = 1.25 -> 1
    const r = fitCells({ width: 800, height: 100 }, { w: 20, h: 20 });
    expect(r.w).toBe(20);
    expect(r.h).toBe(1);
  });

  test("clamps to at least 1 cell", () => {
    const r = fitCells({ width: 1, height: 100000 }, { w: 10, h: 10 });
    expect(r.w).toBeGreaterThanOrEqual(1);
    expect(r.h).toBe(10);
  });
});

describe("encodeImage", () => {
  test("returns null for unsupported caps", () => {
    expect(encodeImage({ mime: "image/png", data: png(4) }, caps("none"), { w: 10, h: 5 })).toBeNull();
  });

  test("returns null for unsupported mime", () => {
    expect(encodeImage({ mime: "image/svg+xml", data: png(4) }, caps("kitty"), { w: 10, h: 5 })).toBeNull();
  });

  test("returns null for empty data", () => {
    expect(encodeImage({ mime: "image/png", data: new Uint8Array(0) }, caps("kitty"), { w: 10, h: 5 })).toBeNull();
  });

  test("kitty: APC escape with cell dims and base64 payload", () => {
    const data = png(3); // bytes 0x89,0x89,0x89 -> base64 "iZiZ" ... compute below
    const out = encodeImage({ mime: "image/png", data }, caps("kitty"), { w: 12, h: 6 });
    expect(out).not.toBeNull();
    expect(out!.startsWith("\x1b_Gf=100,a=T,c=12,r=6,q=2,m=")).toBe(true);
    expect(out!.endsWith("\x1b\\")).toBe(true);
    // payload is base64 of the data
    const m = out!.match(/;([A-Za-z0-9+/=]*)\x1b\\/)!;
    expect(atob(m[1] ?? '')).toBe(String.fromCharCode(0x89, 0x89, 0x89));
  });

  test("kitty: large payloads are chunked with m=1 continuation", () => {
    const data = png(5000); // base64 ~6668 chars -> 2 chunks
    const out = encodeImage({ mime: "image/png", data }, caps("kitty"), { w: 10, h: 5 })!;
    const chunks = out.split("\x1b\\").filter((s) => s.length > 0);
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toContain("m=1");
    expect(chunks[1]).toContain("m=0");
    // reassembled payload decodes to original data
    const joined = chunks
      .map((c) => c.slice(c.indexOf(";") + 1))
      .join("");
    const decoded = atob(joined);
    expect(decoded.length).toBe(5000);
    expect(decoded.charCodeAt(0)).toBe(0x89);
  });

  test("iterm: OSC 1337 with inline dims", () => {
    const data = png(4);
    const out = encodeImage({ mime: "image/png", data }, caps("iterm"), { w: 8, h: 4 })!;
    expect(out.startsWith("\x1b]1337;File=name=image.png;size=4;")).toBe(true);
    expect(out).toContain("inline=1;width=8;height=4;preserveAspectRatio=1:");
    expect(out.endsWith("\x07")).toBe(true);
    const b64 = out.slice(out.lastIndexOf(":") + 1, -1);
    expect(atob(b64).length).toBe(4);
  });

  test("iterm: jpeg gets .jpg name", () => {
    const out = encodeImage({ mime: "image/jpeg", data: png(2) }, caps("iterm"), { w: 8, h: 4 })!;
    expect(out).toContain("name=image.jpg");
  });

  test("sixel: DCS with raster attributes sized from cells", () => {
    const out = encodeImage({ mime: "image/png", data: png(2) }, caps("sixel"), { w: 10, h: 5 })!;
    expect(out.startsWith("\x1bPq\"1;1;100;100")).toBe(true);
    expect(out.endsWith("\x1b\\")).toBe(true);
  });

  test("kitty respects fitted cell dims for tall image", () => {
    const out = encodeImage(
      { mime: "image/png", data: png(2), width: 100, height: 400 },
      caps("kitty"),
      { w: 40, h: 10 },
    )!;
    expect(out).toContain("c=5,r=10");
  });
});
