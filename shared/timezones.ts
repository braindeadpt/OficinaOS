/**
 * Fuso horário efetivo da loja — fonte única.
 *
 * Ordem de resolução: `timezone` das definições → derivado do `countryCode`
 * → `TZ` do processo → `UTC`. Antes desta função, cada consumidor repetia
 * `settings.timezone ?? process.env.TZ ?? "UTC"` (e dois sítios caíam em
 * fallbacks próprios: `Intl…resolvedOptions()` no MCP e `Europe/Lisbon`
 * fixo na página pública da reparação) — com o `gerar-env.ps1` a escrever
 * `TZ=Europe/Lisbon` para todas as lojas, uma loja espanhola ou francesa
 * fechava o dia à hora errada.
 */

/** Fuso IANA principal por país (ISO 3166-1 alpha-2, maiúsculas). */
export const COUNTRY_TIMEZONES: Record<string, string> = {
  PT: "Europe/Lisbon",
  ES: "Europe/Madrid",
  FR: "Europe/Paris",
  GB: "Europe/London",
  IE: "Europe/Dublin",
  DE: "Europe/Berlin",
  IT: "Europe/Rome",
  NL: "Europe/Amsterdam",
  BE: "Europe/Brussels",
  AT: "Europe/Vienna",
  CH: "Europe/Zurich",
  LU: "Europe/Luxembourg",
  AD: "Europe/Andorra",
  PL: "Europe/Warsaw",
  CZ: "Europe/Prague",
  SE: "Europe/Stockholm",
  NO: "Europe/Oslo",
  DK: "Europe/Copenhagen",
  FI: "Europe/Helsinki",
  GR: "Europe/Athens",
  BR: "America/Sao_Paulo",
  US: "America/New_York",
  CV: "Atlantic/Cape_Verde",
  AO: "Africa/Luanda",
  MZ: "Africa/Maputo",
};

export interface ShopTimezoneSettings {
  countryCode?: string | null;
  timezone?: string | null;
}

const validationCache = new Map<string, boolean>();

/** Valida de facto: um nome IANA desconhecido só rebenta no primeiro
 * `format` — melhor rejeitá-lo aqui do que deixar o erro explodir longe
 * da causa (ex.: no render de um recibo ou no envio de uma notificação). */
function isValidIanaTimezone(tz: string): boolean {
  const cached = validationCache.get(tz);
  if (cached !== undefined) {
    return cached;
  }
  let valid = false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    valid = true;
  } catch {
    valid = false;
  }
  validationCache.set(tz, valid);
  return valid;
}

/** Nunca devolve um fuso inválido: um valor que o `Intl` rejeita é
 * ignorado (com aviso no log) e a resolução segue para o nível seguinte.
 * Assim nenhum consumidor precisa de validar outra vez. */
export function resolveShopTimezone(
  settings?: ShopTimezoneSettings | null
): string {
  const explicit = settings?.timezone?.trim();
  if (explicit) {
    if (isValidIanaTimezone(explicit)) {
      return explicit;
    }
    console.warn(
      `[timezone] fuso das definições inválido («${explicit}») — ignorado; segue país → TZ do processo → UTC`
    );
  }
  const cc = settings?.countryCode?.trim().toUpperCase();
  if (cc && COUNTRY_TIMEZONES[cc]) {
    return COUNTRY_TIMEZONES[cc];
  }
  const env = process.env.TZ?.trim();
  if (env) {
    if (isValidIanaTimezone(env)) {
      return env;
    }
    console.warn(
      `[timezone] TZ do processo inválido («${env}») — ignorado; cai em UTC`
    );
  }
  return "UTC";
}

/**
 * Lista para o seletor das definições — os fusos dos países suportados mais
 * os arquipélagos portugueses em destaque. Não é a lista IANA completa
 * (700+ zonas); cobre os países da app e os casos portugueses.
 */
export const TIMEZONE_OPTIONS: { value: string; label: string }[] = [
  { value: "Europe/Lisbon", label: "Europe/Lisbon — Portugal continental" },
  { value: "Atlantic/Azores", label: "Atlantic/Azores — Açores" },
  { value: "Atlantic/Madeira", label: "Atlantic/Madeira — Madeira" },
  { value: "Europe/Madrid", label: "Europe/Madrid — Espanha" },
  { value: "Atlantic/Canary", label: "Atlantic/Canary — Canárias" },
  { value: "Europe/Paris", label: "Europe/Paris — França" },
  { value: "Europe/London", label: "Europe/London — Reino Unido" },
  { value: "Europe/Dublin", label: "Europe/Dublin — Irlanda" },
  { value: "Europe/Berlin", label: "Europe/Berlin — Alemanha" },
  { value: "Europe/Rome", label: "Europe/Rome — Itália" },
  { value: "Europe/Amsterdam", label: "Europe/Amsterdam — Países Baixos" },
  { value: "Europe/Brussels", label: "Europe/Brussels — Bélgica" },
  { value: "Europe/Vienna", label: "Europe/Vienna — Áustria" },
  { value: "Europe/Zurich", label: "Europe/Zurich — Suíça" },
  { value: "Atlantic/Cape_Verde", label: "Atlantic/Cape_Verde — Cabo Verde" },
  { value: "America/Sao_Paulo", label: "America/Sao_Paulo — Brasil" },
  { value: "UTC", label: "UTC" },
];
