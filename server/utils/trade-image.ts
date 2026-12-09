import sharp from "sharp";

const MAX_INPUT_PIXELS = 50_000_000;

// O Trade recebe uma imagem nova, estática e re-codificada. Isto evita copiar
// metadados ou chunks do ficheiro original; a orientação EXIF é aplicada aos
// pixeis antes de a informação ser descartada pelo encode WebP.
export async function renderTradePhoto(input: Buffer): Promise<Buffer | null> {
  try {
    return await sharp(input, {
      animated: false,
      autoOrient: true,
      limitInputPixels: MAX_INPUT_PIXELS,
    })
      .webp({ quality: 85 })
      .toBuffer();
  } catch {
    return null;
  }
}
