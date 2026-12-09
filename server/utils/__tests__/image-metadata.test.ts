import { describe, expect, it } from "vitest";
import { stripImageMetadata } from "../image-metadata.js";

function jpegSegment(marker: number, data: Buffer): Buffer {
  const segment = Buffer.alloc(4 + data.length);
  segment[0] = 0xff;
  segment[1] = marker;
  segment.writeUInt16BE(2 + data.length, 2);
  data.copy(segment, 4);
  return segment;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(1, 8 + data.length);
  return chunk;
}

function webpChunk(type: string, data: Buffer): Buffer {
  const paddedLength = data.length + (data.length % 2);
  const chunk = Buffer.alloc(8 + paddedLength);
  chunk.write(type, 0, "ascii");
  chunk.writeUInt32LE(data.length, 4);
  data.copy(chunk, 8);
  return chunk;
}

function webpFile(chunks: Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  const file = Buffer.alloc(12 + body.length);
  file.write("RIFF", 0, "ascii");
  file.writeUInt32LE(4 + body.length, 4);
  file.write("WEBP", 8, "ascii");
  body.copy(file, 12);
  return file;
}

describe("stripImageMetadata", () => {
  it("removes JPEG APP/COM metadata while preserving the image scan", () => {
    const secret = Buffer.from("GPS Maria Cliente");
    const input = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      jpegSegment(0xe1, secret),
      jpegSegment(0xfe, Buffer.from("notas privadas")),
      jpegSegment(0xdb, Buffer.from([1, 2, 3])),
      jpegSegment(0xda, Buffer.from([1])),
      Buffer.from([9, 9, 0xff, 0xd9]),
    ]);

    const output = stripImageMetadata(input);

    expect(output).not.toBeNull();
    expect(output?.includes(secret)).toBe(false);
    expect(output?.includes(Buffer.from("notas privadas"))).toBe(false);
    expect(output?.includes(Buffer.from([0xff, 0xdb]))).toBe(true);
    expect(output?.includes(Buffer.from([0xff, 0xda]))).toBe(true);
  });

  it("removes JPEG metadata between scans without eating stuffed scan bytes", () => {
    const secret = Buffer.from("cliente entre scans");
    const input = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      jpegSegment(0xdb, Buffer.from([1, 2, 3])),
      jpegSegment(0xda, Buffer.from([1])),
      Buffer.from([0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33]),
      jpegSegment(0xfe, secret),
      jpegSegment(0xc4, Buffer.from([4, 5, 6])),
      jpegSegment(0xda, Buffer.from([1])),
      Buffer.from([0x44, 0xff, 0x00, 0x55]),
      Buffer.from([0xff, 0xd9]),
    ]);

    const output = stripImageMetadata(input);

    expect(output).not.toBeNull();
    expect(output?.includes(secret)).toBe(false);
    expect(
      output?.includes(Buffer.from([0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33]))
    ).toBe(true);
    expect(output?.includes(Buffer.from([0xff, 0xc4]))).toBe(true);
    expect(
      output?.filter(
        (value, index) => value === 0xff && output[index + 1] === 0xda
      )
    ).toHaveLength(2);
  });

  it("removes PNG ancillary chunks that can carry text or EXIF", () => {
    const secret = Buffer.from("Rua Privada 1");
    const input = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", Buffer.alloc(13)),
      pngChunk("tEXt", secret),
      pngChunk("eXIf", Buffer.from("GPS")),
      pngChunk("tRNS", Buffer.from([0, 128, 255])),
      pngChunk("IDAT", Buffer.from([1, 2, 3])),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);

    const output = stripImageMetadata(input);

    expect(output).not.toBeNull();
    expect(output?.includes(secret)).toBe(false);
    expect(output?.includes(Buffer.from("IHDR"))).toBe(true);
    expect(output?.includes(Buffer.from("tRNS"))).toBe(true);
    expect(output?.includes(Buffer.from("IDAT"))).toBe(true);
    expect(output?.includes(Buffer.from("IEND"))).toBe(true);
  });

  it("rejects animated PNGs instead of exporting a different still image", () => {
    const input = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", Buffer.alloc(13)),
      pngChunk("acTL", Buffer.alloc(8)),
      pngChunk("IDAT", Buffer.from([1, 2, 3])),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);

    expect(stripImageMetadata(input)).toBeNull();
  });

  it("removes WebP EXIF/XMP/unknown metadata and clears the extended flags", () => {
    const secret = Buffer.from("cliente@example.com");
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x3c;
    const input = webpFile([
      webpChunk("VP8X", vp8x),
      webpChunk("EXIF", Buffer.from("GPS")),
      webpChunk("XMP ", secret),
      webpChunk("ABCD", Buffer.from("notas privadas")),
      webpChunk("VP8L", Buffer.from([1, 2, 3])),
    ]);

    const output = stripImageMetadata(input);

    expect(output).not.toBeNull();
    expect(output?.includes(secret)).toBe(false);
    expect(output?.includes(Buffer.from("EXIF"))).toBe(false);
    expect(output?.includes(Buffer.from("XMP "))).toBe(false);
    expect(output?.includes(Buffer.from("ABCD"))).toBe(false);
    expect(output?.includes(Buffer.from("VP8L"))).toBe(true);
    const vp8xOffset = output?.indexOf(Buffer.from("VP8X")) ?? -1;
    expect(vp8xOffset).toBeGreaterThanOrEqual(0);
    expect(output?.[vp8xOffset + 8]).toBe(0x10);
  });

  it("fails closed for malformed supported formats", () => {
    expect(
      stripImageMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    ).toBeNull();
    expect(
      stripImageMetadata(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      )
    ).toBeNull();
    expect(stripImageMetadata(Buffer.from("not an image"))).toBeNull();
  });
});
