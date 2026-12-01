import { describe, expect, test } from 'bun:test';
import { detectMime, imageDimensions, resizeImage } from '../src/lib/media.ts';

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function bytes(...parts: Array<number[] | string>): Uint8Array {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === 'string') {
      for (const ch of p) out.push(ch.charCodeAt(0) & 0xff);
    } else {
      out.push(...p);
    }
  }
  return new Uint8Array(out);
}

function u32be(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function u16be(n: number): number[] {
  return [(n >>> 8) & 0xff, n & 0xff];
}

function u16le(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff];
}

function u24le(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff];
}

function u32le(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

function png(width: number, height: number, pad = 0): Uint8Array {
  return bytes(
    PNG_SIG,
    u32be(13),
    'IHDR',
    u32be(width),
    u32be(height),
    [8, 6, 0, 0, 0],
    u32be(0),
    new Array(pad).fill(0),
  );
}

function jpeg(width: number, height: number): Uint8Array {
  return bytes(
    [0xff, 0xd8],
    [0xff, 0xe0],
    u16be(16),
    'JFIF\0',
    [1, 1, 0, 0, 1, 0, 1, 0, 0],
    [0xff, 0xc0],
    u16be(17),
    [8],
    u16be(height),
    u16be(width),
    [3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1],
    [0xff, 0xd9],
  );
}

function gif(width: number, height: number): Uint8Array {
  return bytes('GIF89a', u16le(width), u16le(height), [0, 0, 0]);
}

function webpVp8x(width: number, height: number): Uint8Array {
  return bytes(
    'RIFF',
    u32le(30),
    'WEBP',
    'VP8X',
    u32le(10),
    [0, 0, 0, 0],
    u24le(width - 1),
    u24le(height - 1),
  );
}

function webpVp8(width: number, height: number): Uint8Array {
  return bytes(
    'RIFF',
    u32le(30),
    'WEBP',
    'VP8 ',
    u32le(20),
    [0, 0, 0],
    [0x9d, 0x01, 0x2a],
    u16le(width),
    u16le(height),
  );
}

function webpVp8l(width: number, height: number): Uint8Array {
  const bits = (width - 1) | ((height - 1) << 14);
  return bytes('RIFF', u32le(30), 'WEBP', 'VP8L', u32le(10), [0x2f], u32le(bits));
}

function bmp(width: number, height: number): Uint8Array {
  return bytes('BM', u32le(54), [0, 0, 0, 0], u32le(54), u32le(40), u32le(width), u32le(height), [1, 0, 24, 0]);
}

describe('detectMime', () => {
  test('sniffs PNG magic bytes regardless of extension', () => {
    expect(detectMime('photo.bin', png(4, 4))).toBe('image/png');
  });

  test('sniffs JPEG magic bytes', () => {
    expect(detectMime('noext', jpeg(4, 4))).toBe('image/jpeg');
  });

  test('sniffs GIF, WEBP, BMP', () => {
    expect(detectMime('a', gif(2, 2))).toBe('image/gif');
    expect(detectMime('a', webpVp8x(2, 2))).toBe('image/webp');
    expect(detectMime('a', bmp(2, 2))).toBe('image/bmp');
  });

  test('sniffs PDF and ZIP containers', () => {
    expect(detectMime('doc', bytes('%PDF-1.7'))).toBe('application/pdf');
    expect(detectMime('doc', bytes([0x50, 0x4b, 0x03, 0x04]))).toBe('application/zip');
  });

  test('sniffs SVG from text head', () => {
    expect(detectMime('logo', bytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe('image/svg+xml');
  });

  test('falls back to extension when magic is unknown', () => {
    expect(detectMime('notes.md', bytes('hello world'))).toBe('text/markdown');
    expect(detectMime('data.json', bytes('{"a":1}'))).toBe('application/json');
    expect(detectMime('archive.tar', bytes([1, 2, 3]))).toBe('application/x-tar');
  });

  test('falls back to text/plain for undecorated UTF-8', () => {
    expect(detectMime('README', bytes('just some prose\nsecond line'))).toBe('text/plain');
  });

  test('falls back to octet-stream for binary without extension', () => {
    expect(detectMime('blob', bytes([0x00, 0x01, 0x02, 0x00, 0xff]))).toBe('application/octet-stream');
  });

  test('handles empty input', () => {
    expect(detectMime('empty.txt', new Uint8Array())).toBe('text/plain');
    expect(detectMime('', new Uint8Array())).toBe('application/octet-stream');
  });

  test('ignores query strings and dotfiles in extension lookup', () => {
    expect(detectMime('a/b/c.png?v=2', bytes([1, 2, 3]))).toBe('image/png');
    expect(detectMime('.gitignore', bytes('node_modules'))).toBe('text/plain');
  });
});

describe('imageDimensions', () => {
  test('parses PNG IHDR', () => {
    expect(imageDimensions(png(1920, 1080))).toEqual({ width: 1920, height: 1080, format: 'png' });
  });

  test('parses JPEG SOF0 after APP0', () => {
    expect(imageDimensions(jpeg(800, 600))).toEqual({ width: 800, height: 600, format: 'jpeg' });
  });

  test('parses GIF logical screen descriptor', () => {
    expect(imageDimensions(gif(320, 240))).toEqual({ width: 320, height: 240, format: 'gif' });
  });

  test('parses WEBP VP8X canvas size', () => {
    expect(imageDimensions(webpVp8x(1000, 500))).toEqual({ width: 1000, height: 500, format: 'webp' });
  });

  test('parses WEBP VP8 lossy frame size', () => {
    expect(imageDimensions(webpVp8(640, 480))).toEqual({ width: 640, height: 480, format: 'webp' });
  });

  test('parses WEBP VP8L lossless size from a 25-byte header', () => {
    expect(imageDimensions(webpVp8l(1000, 500))).toEqual({ width: 1000, height: 500, format: 'webp' });
  });

  test('parses BMP header', () => {
    expect(imageDimensions(bmp(64, 32))).toEqual({ width: 64, height: 32, format: 'bmp' });
  });

  test('returns null for truncated or unknown data', () => {
    expect(imageDimensions(new Uint8Array())).toBeNull();
    expect(imageDimensions(bytes([1, 2, 3, 4]))).toBeNull();
    expect(imageDimensions(PNG_SIG.slice(0, 8) as unknown as Uint8Array)).toBeNull();
    expect(imageDimensions(bytes(PNG_SIG, [0, 0, 0, 13]))).toBeNull();
  });

  test('returns null for zero-sized PNG', () => {
    expect(imageDimensions(png(0, 0))).toBeNull();
  });
});

describe('resizeImage', () => {
  test('passes through small images untouched', async () => {
    const data = png(100, 100);
    const out = await resizeImage(data);
    expect(out).toBe(data);
  });

  test('passes through images within the default dimension bound', async () => {
    const data = png(1568, 1568);
    expect(await resizeImage(data)).toBe(data);
  });

  test('warns but passes through oversized images', async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => void warnings.push(String(msg));
    try {
      const data = png(4000, 3000);
      const out = await resizeImage(data);
      expect(out).toBe(data);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain('4000x3000');
    } finally {
      console.warn = original;
    }
  });

  test('honours a custom maxDim', async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => void warnings.push(String(msg));
    try {
      const data = png(200, 200);
      expect(await resizeImage(data, 100)).toBe(data);
      expect(warnings.length).toBe(1);
      expect(await resizeImage(data, 500)).toBe(data);
      expect(warnings.length).toBe(1);
    } finally {
      console.warn = original;
    }
  });

  test('warns when the 20 MiB cap is exceeded', async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => void warnings.push(String(msg));
    try {
      const data = new Uint8Array(20 * 1024 * 1024 + 1);
      const out = await resizeImage(data);
      expect(out).toBe(data);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain('cap');
    } finally {
      console.warn = original;
    }
  });

  test('passes through non-image data silently', async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => void warnings.push(String(msg));
    try {
      const data = bytes('plain text');
      expect(await resizeImage(data)).toBe(data);
      expect(warnings.length).toBe(0);
    } finally {
      console.warn = original;
    }
  });

  test('handles empty input', async () => {
    const data = new Uint8Array();
    expect(await resizeImage(data)).toBe(data);
  });
});
