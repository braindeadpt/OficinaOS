const JPEG_SOI = 0xff_d8;
const JPEG_SOS = 0xda;
const JPEG_COM = 0xfe;
const JPEG_EOI = 0xd9;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const WEBP_METADATA_FLAG_BITS = [0x20, 0x08, 0x04];
const WEBP_IMAGE_CHUNKS = new Set([
  "ALPH",
  "ANIM",
  "ANMF",
  "VP8 ",
  "VP8L",
  "VP8X",
]);

function isJpeg(buffer: Buffer): boolean {
  return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8;
}

function isPng(buffer: Buffer): boolean {
  return (
    buffer.length >= PNG_SIGNATURE.length &&
    buffer.subarray(0, 8).equals(PNG_SIGNATURE)
  );
}

function isWebp(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

function isStandaloneJpegMarker(marker: number): boolean {
  return (
    marker === JPEG_SOI || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)
  );
}

function isJpegMetadataMarker(marker: number): boolean {
  return (marker >= 0xe0 && marker <= 0xef) || marker === JPEG_COM;
}

function readJpegSegment(buffer: Buffer, start: number) {
  let offset = start;
  if (buffer[offset] !== 0xff) {
    return null;
  }
  while (offset < buffer.length && buffer[offset] === 0xff) {
    offset += 1;
  }
  if (offset >= buffer.length) {
    return null;
  }
  const marker = buffer[offset];
  const markerEnd = offset + 1;
  if (isStandaloneJpegMarker(marker)) {
    return { marker, markerEnd, segmentEnd: markerEnd };
  }
  if (markerEnd + 2 > buffer.length) {
    return null;
  }
  const segmentLength = buffer.readUInt16BE(markerEnd);
  const segmentEnd = markerEnd + segmentLength;
  if (segmentLength < 2 || segmentEnd > buffer.length) {
    return null;
  }
  return { marker, markerEnd, segmentEnd };
}

function findJpegScanEnd(buffer: Buffer, start: number): number | null {
  let offset = start;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const markerStart = offset;
    while (offset < buffer.length && buffer[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buffer.length) {
      return null;
    }
    const marker = buffer[offset];
    offset += 1;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    return markerStart;
  }
  return null;
}

function stripJpegMetadata(buffer: Buffer): Buffer | null {
  const parts: Buffer[] = [buffer.subarray(0, 2)];
  let offset = 2;
  let sawScan = false;

  while (offset < buffer.length) {
    const segment = readJpegSegment(buffer, offset);
    if (!segment) {
      return null;
    }
    if (!isJpegMetadataMarker(segment.marker)) {
      parts.push(buffer.subarray(offset, segment.segmentEnd));
    }
    if (segment.marker === JPEG_SOS) {
      const scanEnd = findJpegScanEnd(buffer, segment.segmentEnd);
      if (scanEnd === null) {
        return null;
      }
      parts.push(buffer.subarray(segment.segmentEnd, scanEnd));
      sawScan = true;
      offset = scanEnd;
      continue;
    }
    if (segment.marker === JPEG_EOI) {
      return sawScan ? Buffer.concat(parts) : null;
    }
    offset = segment.segmentEnd;
  }
  return null;
}

function stripPngMetadata(buffer: Buffer): Buffer | null {
  const parts: Buffer[] = [buffer.subarray(0, PNG_SIGNATURE.length)];
  let offset = PNG_SIGNATURE.length;
  let sawEnd = false;

  while (offset + 8 <= buffer.length) {
    const chunkLength = buffer.readUInt32BE(offset);
    const totalLength = chunkLength + 12;
    if (chunkLength > buffer.length || offset + totalLength > buffer.length) {
      return null;
    }
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    if (type === "acTL" || type === "fcTL" || type === "fdAT") {
      return null;
    }
    const first = type.charCodeAt(0);
    if ((first >= 65 && first <= 90) || type === "tRNS") {
      parts.push(buffer.subarray(offset, offset + totalLength));
    }
    offset += totalLength;
    if (type === "IEND") {
      sawEnd = true;
      break;
    }
  }
  return sawEnd ? Buffer.concat(parts) : null;
}

function readWebpChunk(buffer: Buffer, offset: number) {
  if (offset + 8 > buffer.length) {
    return null;
  }
  const type = buffer.subarray(offset, offset + 4).toString("ascii");
  const chunkLength = buffer.readUInt32LE(offset + 4);
  const dataEnd = offset + 8 + chunkLength;
  const paddedEnd = dataEnd + (chunkLength % 2);
  if (dataEnd > buffer.length || paddedEnd > buffer.length) {
    return null;
  }
  return { chunkLength, paddedEnd, type };
}

function clearWebpMetadataFlags(chunk: Buffer): Buffer {
  if (chunk.length <= 8) {
    return chunk;
  }
  let flags = chunk[8];
  for (const bit of WEBP_METADATA_FLAG_BITS) {
    if (Math.floor(flags / bit) % 2 === 1) {
      flags -= bit;
    }
  }
  chunk[8] = flags;
  return chunk;
}

function stripWebpMetadata(buffer: Buffer): Buffer | null {
  const chunks: Buffer[] = [];
  let offset = 12;
  let hasImageData = false;

  while (offset + 8 <= buffer.length) {
    const parsed = readWebpChunk(buffer, offset);
    if (!parsed) {
      return null;
    }
    if (WEBP_IMAGE_CHUNKS.has(parsed.type)) {
      const chunk = Buffer.from(buffer.subarray(offset, parsed.paddedEnd));
      chunks.push(
        parsed.type === "VP8X" ? clearWebpMetadataFlags(chunk) : chunk
      );
      hasImageData =
        hasImageData || ["VP8 ", "VP8L", "ANMF"].includes(parsed.type);
    }
    offset = parsed.paddedEnd;
  }
  if (!hasImageData) {
    return null;
  }

  const body = Buffer.concat(chunks);
  const output = Buffer.alloc(12 + body.length);
  output.write("RIFF", 0, "ascii");
  output.writeUInt32LE(4 + body.length, 4);
  output.write("WEBP", 8, "ascii");
  body.copy(output, 12);
  return output;
}

// Fotos locais podem conservar EXIF/XMP/PNG text para uso interno, mas esses
// metadados nunca podem atravessar a fronteira para o Trade. O parser é
// fail-closed: um formato declarado que não conseguimos reescrever não é enviado.
export function stripImageMetadata(buffer: Buffer): Buffer | null {
  if (isJpeg(buffer)) {
    return stripJpegMetadata(buffer);
  }
  if (isPng(buffer)) {
    return stripPngMetadata(buffer);
  }
  if (isWebp(buffer)) {
    return stripWebpMetadata(buffer);
  }
  return null;
}
