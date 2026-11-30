const TEMPLATE_VAR_RE = /\{\{(\w+)\}\}/g;
const CONDITIONAL_RE = /\{\{if\s+(\w+)\}\}([\s\S]*?)\{\{endif\}\}/g;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatNumber(value: number, locale: string): string {
  return new Intl.NumberFormat(locale).format(value);
}

function formatDate(value: string, locale: string, timeZone?: string): string {
  // Datas só de dia ("2026-12-01") são civis: formatam-se como estão, sem
  // conversão — 1 de dezembro é 1 de dezembro em qualquer fuso. Tratá-las
  // como instante UTC empurrava o dia para trás nos fusos atrás de UTC
  // (Açores). Datas com hora são instantes e convertem-se para o fuso da
  // loja.
  if (ISO_DATE_ONLY_RE.test(value)) {
    const [y, m, d] = value.split("-").map(Number);
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(y, m - 1, d)));
  }
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(value));
}

/** Um fuso inválido gravado antes da validação IANA não pode derrubar o
 * envio da notificação — degrada para sem fuso (comportamento anterior). */
export function safeResolveShopTimezone(
  resolve: () => string
): string | undefined {
  try {
    const tz = resolve();
    // valida de facto: IANA desconhecido só rebenta no primeiro format
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz;
  } catch {
    return;
  }
}

/** A mesma formatação de valores aplicada na expansão do corpo — números
 * e datas no locale/fuso dados. Os parâmetros posicionais dos modelos da
 * Meta levam os valores já formatados, não os ISO crus. */
export function formatTemplateVars(
  vars: Record<string, string | number>,
  locale = "en",
  timeZone?: string
): Record<string, string> {
  const processedVars: Record<string, string> = {};
  for (const [key, value] of Object.entries(vars)) {
    if (typeof value === "number") {
      processedVars[key] = formatNumber(value, locale);
    } else if (
      typeof value === "string" &&
      ISO_DATE_RE.test(value) &&
      !Number.isNaN(Date.parse(value))
    ) {
      processedVars[key] = formatDate(value, locale, timeZone);
    } else {
      processedVars[key] = String(value ?? "");
    }
  }
  return processedVars;
}

export function renderTemplate(
  body: string,
  vars: Record<string, string | number>,
  locale = "en",
  timeZone?: string
): string {
  let result = body;

  result = result.replace(
    CONDITIONAL_RE,
    (_match, key: string, content: string) => {
      const value = vars[key];
      if (value === undefined || value === null || value === "") {
        return "";
      }
      return content;
    }
  );

  const processedVars = formatTemplateVars(vars, locale, timeZone);

  result = result.replace(
    TEMPLATE_VAR_RE,
    (_match, key: string) => processedVars[key] ?? ""
  );

  return result;
}
