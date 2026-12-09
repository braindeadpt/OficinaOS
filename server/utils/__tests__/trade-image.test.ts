import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { renderTradePhoto } from "../trade-image.js";

async function jpegWithExif(secret: string): Promise<Buffer> {
  return await sharp({
    create: { width: 2, height: 1, channels: 3, background: "#ff0000" },
  })
    .jpeg()
    .withExif({ IFD0: { ImageDescription: secret, Orientation: "1" } })
    .toBuffer();
}

function patchOrientation(buffer: Buffer, orientation: number): Buffer {
  const pattern = Buffer.from("120103000100000001000000", "hex");
  const index = buffer.indexOf(pattern);
  if (index < 0) {
    throw new Error("orientation fixture missing");
  }
  const copy = Buffer.from(buffer);
  copy[index + 8] = orientation;
  return copy;
}

function webpChunkTypes(buffer: Buffer): string[] {
  const types: string[] = [];
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const type = buffer.subarray(offset, offset + 4).toString("ascii");
    const length = buffer.readUInt32LE(offset + 4);
    types.push(type);
    offset += 8 + length + (length % 2);
  }
  return types;
}

describe("renderTradePhoto", () => {
  it("re-encodes JPEG pixels as static WebP without copying metadata or original bytes", async () => {
    const secret = "GPS Rua Privada 1";
    const input = await jpegWithExif(secret);

    const output = await renderTradePhoto(input);

    expect(output).not.toBeNull();
    expect(output?.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(output?.subarray(8, 12).toString("ascii")).toBe("WEBP");
    expect(output?.includes(Buffer.from(secret))).toBe(false);
    expect(output?.includes(input)).toBe(false);
    if (!output) {
      throw new Error("render failed");
    }
    const metadata = await sharp(output).metadata();
    expect(metadata.format).toBe("webp");
    expect(metadata.exif).toBeUndefined();
    for (const extra of ["EXIF", "XMP ", "ICCP", "ANIM", "ANMF"]) {
      expect(webpChunkTypes(output)).not.toContain(extra);
    }
  });

  it("applies EXIF orientation to pixels before dropping the orientation tag", async () => {
    const input = patchOrientation(await jpegWithExif("private"), 6);
    expect((await sharp(input).metadata()).orientation).toBe(6);

    const output = await renderTradePhoto(input);
    if (!output) {
      throw new Error("render failed");
    }

    const metadata = await sharp(output).metadata();
    expect(metadata.width).toBe(1);
    expect(metadata.height).toBe(2);
    expect(metadata.orientation).toBeUndefined();
  });

  it("uses only the first frame of an animated image", async () => {
    const red = await sharp({
      create: { width: 2, height: 2, channels: 3, background: "#ff0000" },
    })
      .png()
      .toBuffer();
    const blue = await sharp({
      create: { width: 2, height: 2, channels: 3, background: "#0000ff" },
    })
      .png()
      .toBuffer();
    const animated = await sharp([red, blue], {
      join: { animated: true },
    })
      .webp()
      .toBuffer();
    expect((await sharp(animated).metadata()).pages).toBe(2);

    const output = await renderTradePhoto(animated);
    if (!output) {
      throw new Error("render failed");
    }

    const metadata = await sharp(output).metadata();
    expect(metadata.pages).toBeUndefined();
    const pixels = await sharp(output).raw().toBuffer();
    expect(pixels[0]).toBeGreaterThan(200);
    expect(pixels[2]).toBeLessThan(40);
  });

  it("keeps transparent pixels while reconstructing PNG as WebP", async () => {
    const input = await sharp({
      create: { width: 1, height: 1, channels: 4, background: "#11223300" },
    })
      .png()
      .toBuffer();

    const output = await renderTradePhoto(input);
    if (!output) {
      throw new Error("render failed");
    }

    const pixel = await sharp(output).raw().toBuffer();
    expect(pixel[3]).toBe(0);
  });

  it("fails closed for malformed input", async () => {
    await expect(
      renderTradePhoto(Buffer.from("not an image"))
    ).resolves.toBeNull();
  });
});
