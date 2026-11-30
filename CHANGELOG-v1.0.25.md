# OficinaOS v1.0.25 — notas da versão

## Português

### Fuso horário da loja

- **Fuso efetivo único e correto.** As datas do ponto, dos resumos, dos recibos, das faturas e de todos os documentos impressos passam a seguir uma única regra: o fuso das Definições da loja; se estiver vazio, o fuso derivado do país da loja (PT→Lisboa, ES→Madrid, FR→Paris, GB→Londres, …); só depois o `TZ` do processo e, em último caso, UTC. Antes, cada parte da app aplicava a sua própria regra e uma loja fora de Portugal fechava o dia à hora errada.
- **Campo «Fuso horário» nas Definições**, com os Açores e a Madeira em destaque para Portugal e as Canárias para Espanha. Vazio = «Automático (do país)».
- **Atenção, lojas espanholas nas Canárias:** o fuso automático de Espanha passa a ser `Europe/Madrid` — uma hora à frente das Canárias. Abram as Definições e escolham `Atlantic/Canary` no campo «Fuso horário».
- **Instalações existentes de lojas ES/FR:** se o país já estava correto nas Definições, o fuso efetivo passa a ser o do país em vez do `TZ` do processo — quase sempre a correção que faltava. Para manter o fuso antigo, definam-no explicitamente no campo «Fuso horário».
- O `gerar-env.ps1` deixa de escrever `TZ=Europe/Lisbon` para todas as lojas; o fuso escolhido nas Definições é validado (só nomes IANA) e gravado.
- **Caixa e mudança de fuso:** o fuso só pode mudar num dia sem nenhuma sessão de caixa (aberta ou fechada), para que nenhum pagamento seja contado em dois fechos. Limitação conhecida: nos Açores, na hora repetida da mudança de hora (00:00–01:00, um domingo de outubro), algo registado nessa hora pode ser atribuído ao dia errado.

## English

### Shop timezone

- **Single, correct effective timezone.** Dates in time tracking, summaries, receipts, invoices and every printed document now follow a single rule: the timezone in the shop Settings; if empty, the timezone derived from the shop's country (PT→Lisbon, ES→Madrid, FR→Paris, GB→London, …); then the process `TZ`; finally UTC. Before, each part of the app applied its own rule and a shop outside Portugal ended its day at the wrong time.
- **New "Timezone" field in Settings**, with the Azores and Madeira highlighted for Portugal and the Canary Islands for Spain. Empty = "Automatic (from the country)".
- **Attention, Spanish shops in the Canary Islands:** Spain's automatic timezone is now `Europe/Madrid` — one hour ahead of the Canaries. Open Settings and pick `Atlantic/Canary` in the "Timezone" field.
- **Existing ES/FR shop installs:** if the country was already correct in Settings, the effective timezone now comes from the country instead of the process `TZ` — almost always the fix that was missing. To keep the old timezone, set it explicitly in the "Timezone" field.
- `gerar-env.ps1` no longer writes `TZ=Europe/Lisbon` for every shop; the timezone chosen in Settings is validated (IANA names only) and persisted.
- **Cash register and timezone changes:** the timezone can only change on a day with no cash session at all (open or closed), so no payment is ever counted in two closings. Known limitation: in the Azores, during the repeated hour of the clock change (00:00–01:00, one October Sunday), anything recorded in that hour may be attributed to the wrong day.
