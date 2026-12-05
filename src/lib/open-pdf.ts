/** Abre um PDF gerado no browser sem passar por uma transferência. Em HTTP
 * de rede local o Chrome bloqueia `<a download>` de blobs; navegar para o
 * blob abre o visualizador nativo, onde o utilizador imprime ou guarda. */
export function openPdfBlob(blob: Blob): { opened: boolean; url: string } {
  const url = URL.createObjectURL(blob);
  const win = window.open(url, "_blank");
  if (win) {
    win.opener = null;
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return { opened: win !== null, url };
}

/** Substitui um URL de fallback e liberta o blob anterior quando ele deixa
 * de estar visível/ser substituído. */
export function replacePdfObjectUrl(
  current: string | null,
  next: string | null
): string | null {
  if (current && current !== next) {
    URL.revokeObjectURL(current);
  }
  return next;
}
