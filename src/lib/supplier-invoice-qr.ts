import jsQR from "jsqr";

function scanCanvas(canvas: HTMLCanvasElement): string | null {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    return null;
  }
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  return (
    jsQR(image.data, image.width, image.height, {
      inversionAttempts: "attemptBoth",
    })?.data ?? null
  );
}

function looksLikeAtInvoiceQr(value: string): boolean {
  return (
    value.startsWith("A:") &&
    value.includes("*B:") &&
    value.includes("*D:") &&
    value.includes("*G:") &&
    value.includes("*H:")
  );
}

/** jsQR devolve um único código por imagem. Como algumas faturas têm vários
 * QR (pagamento, certificação, transporte), varremos também grelhas 2×2 e 3×3
 * sobrepostas e preferimos o candidato com a estrutura da AT. */
function scanCanvasRegions(canvas: HTMLCanvasElement): string | null {
  const full = scanCanvas(canvas);
  if (full && looksLikeAtInvoiceQr(full)) {
    return full;
  }
  let fallback = full;
  for (const divisions of [2, 3]) {
    for (let row = 0; row < divisions; row += 1) {
      for (let column = 0; column < divisions; column += 1) {
        const width = Math.ceil(canvas.width / divisions);
        const height = Math.ceil(canvas.height / divisions);
        const overlapX = Math.ceil(width * 0.2);
        const overlapY = Math.ceil(height * 0.2);
        const x = Math.max(0, column * width - overlapX);
        const y = Math.max(0, row * height - overlapY);
        const tileWidth = Math.min(canvas.width - x, width + overlapX * 2);
        const tileHeight = Math.min(canvas.height - y, height + overlapY * 2);
        const tile = document.createElement("canvas");
        tile.width = tileWidth;
        tile.height = tileHeight;
        const context = tile.getContext("2d", { willReadFrequently: true });
        if (!context) {
          continue;
        }
        context.drawImage(
          canvas,
          x,
          y,
          tileWidth,
          tileHeight,
          0,
          0,
          tileWidth,
          tileHeight
        );
        const found = scanCanvas(tile);
        if (!found) {
          continue;
        }
        if (looksLikeAtInvoiceQr(found)) {
          return found;
        }
        fallback ??= found;
      }
    }
  }
  return fallback;
}

async function imageElement(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    return image;
  } finally {
    // O decode já materializou o bitmap; revogar cedo evita reter fotos grandes.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/** Descodifica o QR de uma fotografia/imagem sem enviar nada para fora do browser. */
export async function extractQrFromImage(file: File): Promise<string | null> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  const canvas = document.createElement("canvas");
  if (bitmap) {
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) {
      return null;
    }
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return scanCanvasRegions(canvas);
  }

  const image = await imageElement(file);
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    return null;
  }
  context.drawImage(image, 0, 0);
  return scanCanvasRegions(canvas);
}

/** Renderiza cada página do PDF com pdf.js e procura o QR localmente. */
export async function extractQrFromPdf(file: File): Promise<string | null> {
  const [pdfjs, worker] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const documentTask = pdfjs.getDocument({ data: await file.arrayBuffer() });
  const pdf = await documentTask.promise;
  try {
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 2.5 });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) {
        continue;
      }
      await page.render({ canvas, canvasContext: context, viewport }).promise;
      const found = scanCanvasRegions(canvas);
      if (found) {
        return found;
      }
    }
    return null;
  } finally {
    await documentTask.destroy();
  }
}
