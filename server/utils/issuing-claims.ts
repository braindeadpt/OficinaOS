/** Claims de emissão em curso NESTE processo. O deployment é single-instance
 * (como o worker do outbox): uma emissão viva — mesmo que ultrapasse o TTL
 * da marca na base de dados — continua a bloquear mutações de linhas. */
export const issuingKeys = new Set<string>();
