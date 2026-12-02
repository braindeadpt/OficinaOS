/** Claims de emissão em curso NESTE processo. O deployment é single-instance
 * (como o worker do outbox): uma emissão viva — mesmo que ultrapasse o TTL
 * da marca na base de dados — continua a bloquear mutações de linhas. */
export const issuingKeys = new Set<string>();

/** Subconjunto de issuingKeys cuja última emissão falhou de forma ambígua.
 * O hold continua a bloquear mutações financeiras, mas uma nova emissão pode
 * entrar para fazer a recuperação pela referência/chave — essa recuperação é
 * uma leitura e nunca uma segunda emissão às cegas. */
export const ambiguousIssuingKeys = new Set<string>();
