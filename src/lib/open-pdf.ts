/** Abre a janela no clique, enquanto a ativação do utilizador ainda é válida.
 * O pedido assíncrono do PDF navega depois esta janela para o blob. */
export function openPdfBlankWindow(): Window | null {
  const win = window.open("about:blank", "_blank");
  if (win) {
    win.opener = null;
  }
  return win;
}

/** Abre um PDF gerado no browser sem passar por uma transferência. Em HTTP
 * de rede local o Chrome bloqueia `<a download>` de blobs; navegar para o
 * blob abre o visualizador nativo, onde o utilizador imprime ou guarda. */
export function openPdfBlob(
  blob: Blob,
  targetWindow?: Window | null
): { opened: boolean; url: string } {
  const url = URL.createObjectURL(blob);
  const win =
    targetWindow === undefined ? window.open(url, "_blank") : targetWindow;
  const opened = win !== null && !win.closed;
  if (win && opened) {
    win.opener = null;
    if (targetWindow !== undefined) {
      win.location.href = url;
    }
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return { opened, url };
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
