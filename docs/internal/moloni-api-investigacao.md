# MX0 — Investigação da API Moloni

> Documento de investigação (sem código), paralelo a
> [`invoicexpress-api-investigacao.md`](./invoicexpress-api-investigacao.md).
> Cada resposta tem ligação para documentação oficial do Moloni. Quando a
> documentação não responde com certeza, o texto diz explicitamente
> **«não documentado»** — sem inferências.
>
> Modelo de integração assumido: numa loja Moloni, o Moloni é o dono de
> clientes, artigos, preços e stock; a OficinaOS trabalha por cima, lendo e
> escrevendo pela API.
>
> **Âmbito produto/API:** existem duas superfícies oficiais distintas. Este
> documento investiga a API **v1** publicada em `moloni.pt/dev`
> (`https://api.moloni.pt/v1/…`,
> REST-like com `company_id`, `document_set_id`, `product_id`), porque é essa a
> terminologia do modelo em análise ([introdução](https://www.moloni.pt/dev/),
> [utilização](https://www.moloni.pt/dev/utilizacao/)). O Moloni anuncia também
> **Moloni ON** como «o futuro da faturação» ([moloni.pt](https://www.moloni.pt/));
> o Moloni ON tem uma API GraphQL separada, com OAuth/API Keys e add-on de
> acesso à API por empresa ([documentação Moloni ON](https://docs.molonion.pt/)).
> **Este documento não cobre o Moloni ON**; se as lojas-alvo usarem esse produto,
> é precisa uma investigação própria antes de desenhar o conector.

## 1. Autenticação OAuth 2.0 e escolha da empresa

A API usa **OAuth 2.0** e documenta dois fluxos
([autenticação](https://www.moloni.pt/dev/autenticacao/)):

1. **Aplicações web — authorization code**, o fluxo recomendado pelo Moloni:
   - o utilizador é redirecionado para
     `https://www.moloni.pt/ac/root/oauth/?response_type=code&client_id=…&redirect_uri=…`;
   - depois do login e consentimento, o Moloni redireciona para o callback com
     `code`;
   - a aplicação troca o código em
     `GET https://api.moloni.pt/v1/grant/?grant_type=authorization_code&client_id=…&redirect_uri=…&client_secret=…&code=…`.
2. **Aplicações nativas — password grant**, em que username/password do
   utilizador são enviados diretamente para
   `grant_type=password`. O próprio Moloni recomenda não persistir a password;
   este fluxo é útil para testes manuais, mas é uma má opção para a OficinaOS
   porque obrigaria a loja a entregar a password à aplicação.

A resposta traz `access_token`, `refresh_token`, `token_type=bearer`,
`expires_in=3600` e `scope=null`. Validade documentada: **access token 1 hora**,
**refresh token 14 dias**. O refresh faz-se em
`grant_type=refresh_token` e devolve **novo access token e novo refresh token**;
se o refresh token expirar, o utilizador tem de repetir a autenticação
([validade e refresh](https://www.moloni.pt/dev/autenticacao/)). Não estão
documentados scopes granulares nem rotação/invalidação explícita do refresh
token anterior — **não documentado**.

Depois de autenticado, todos os pedidos de dados são `POST` e levam o
`access_token` **na query string**. O corpo pode ser
`application/x-www-form-urlencoded` (predefinição) ou JSON se o URL tiver
`json=true`; pode ainda levar `human_errors=true` para erros verbosos
([utilização](https://www.moloni.pt/dev/utilizacao/)). O desenho coloca tokens
em URLs, por isso a implementação deve evitar registar URLs completos em logs.

Exemplo:

```
POST https://api.moloni.pt/v1/customers/getByVat/?access_token=TOKEN&json=true

{"company_id": 123, "vat": "501234567", "qty": 50, "offset": 0}
```

**Conta com várias empresas:** o token representa o utilizador; quase todos os
endpoints exigem `company_id` no corpo. O endpoint
`POST /v1/companies/getAll/` devolve todas as empresas a que o utilizador tem
acesso, com `company_id`, nome, NIF e país
([companies/getAll](https://www.moloni.pt/dev/company/company/getall/)).
Portanto, a OficinaOS deve guardar por loja: tokens + `company_id` escolhido no
emparelhamento. `companies/getOne` devolve o detalhe da empresa, incluindo a
subscrição e CAEs ([companies/getOne](https://www.moloni.pt/dev/company/company/getone/)).

## 2. Registo da aplicação na área de programadores

A documentação oficial diz que um developer **não precisa de uma conta paga**
para desenvolver para clientes Moloni, mas precisa de login válido, Developer ID
e Client Secret; o acesso aos dados de uma empresa depende do plano dessa conta
([criar uma conta](https://www.moloni.pt/dev/criar-uma-conta/),
[introdução](https://www.moloni.pt/dev/)).

Passos documentados:

1. Criar/entrar numa conta Moloni.
2. Ir a **Configurações → Developers → Configuração de conta e API**.
3. Ativar a opção **Ativar API**.
4. Definir o **Developer ID** e a **URI de Resposta (Callback)**.
5. Clicar em **Atualizar**; o Moloni gera a **Chave Secreta** (`client_secret`).
6. Usar Developer ID como `client_id` e Chave Secreta como `client_secret` no
   fluxo OAuth.

Na página de planos atual, «API e sites de E-commerce» aparece no plano **Flex**
([planos](https://www.moloni.pt/planos/)). A página diz que qualquer plano pode
ser experimentado durante 30 dias, mas não diz explicitamente se a conta trial
tem acesso completo à API — **não documentado**; verificação ao vivo n.º 1.

## 3. Limites de pedidos e formato de erros

A Política de Utilização Aceitável define: **10 pedidos/segundo ou 200/minuto**
à API, 20.000 documentos emitidos/mês e limites de catálogo como 75.000 clientes
ou produtos ([Política de Utilização Aceitável](https://www.moloni.pt/legal/?file=utilizacao-aceitavel)).
O comportamento ao exceder o limite — HTTP status, corpo, headers de retry —
não está documentado na API: **não documentado**.

Erros documentados
([controlo de erros](https://www.moloni.pt/dev/controlo-de-erros/)):

- **Autenticação:** HTTP 400 com JSON `{error, error_description}`; exemplos:
  `invalid_client`, `invalid_grant`, `redirect_uri_mismatch`,
  `unsupported_grant_type`.
- **Validação de dados:** array de erros em que cada item é
  `«código de erro» + espaço + «nome do campo»`. Exemplo documentado:
  `1 name` (campo obrigatório), `3 email` (email inválido),
  `2 language_id 1 0` (inteiro maior que zero). Com `human_errors=true`, cada
  erro traz `code` e `description`.
- Os códigos incluem obrigatório (1), formato numérico (2), email inválido (3),
  valor único (4), valor fora da lista (5), URL inválido (6), código postal (7),
  NIF português (8), data (9), associação de documento inválida (10) e documento
  não comunicável à AT (11). O HTTP status destes erros de validação não é
  indicado — **não documentado**.

## 4. Clientes: procura, criação, atualização e código

### Procurar

- **Por NIF:** `POST /v1/customers/getByVat/` com `company_id` e `vat`
  ([getByVat](https://www.moloni.pt/dev/entities/customers/getbyvat/)). A
  documentação não diz se a correspondência é exata ou parcial — **não
  documentado**; validar ao vivo.
- **Por email:** `POST /v1/customers/getByEmail/`
  ([getByEmail](https://www.moloni.pt/dev/entities/customers/getbyemail/)).
- **Pesquisa geral:** `POST /v1/customers/getBySearch/` pesquisa apenas
  **número, contribuinte e nome** — o telefone **não** está incluído
  ([getBySearch](https://www.moloni.pt/dev/entities/customers/getbysearch/)).
- **Por telefone:** não existe endpoint documentado de procura por telefone —
  **não documentado/indisponível na superfície documentada**. A alternativa é
  manter um índice local sincronizado ou percorrer `customers/getAll`
  ([getAll](https://www.moloni.pt/dev/entities/customers/getall/)), que devolve
  `phone` e `contact_phone`, com paginação máxima de 50 por pedido.
- **Por código de cliente:** `customers/getByNumber`
  ([getByNumber](https://www.moloni.pt/dev/entities/customers/getbynumber/)).

### Criar e atualizar

`POST /v1/customers/insert/` cria clientes
([insert](https://www.moloni.pt/dev/entities/customers/insert/)). Campos
obrigatórios documentados: `company_id`, `vat`, `number` (máx. 20), `name`,
`language_id`, `address`, `city`, `country_id`, `maturity_date_id` e
`payment_method_id`. `zip_code`, `email`, `phone` e contactos são opcionais.
Para Portugal, o contribuinte e o código postal têm de ser válidos quando
preenchidos.

O **código do cliente** é o campo `number`, não o `customer_id` interno. O
endpoint `customers/getNextNumber` devolve o próximo código disponível
([getNextNumber](https://www.moloni.pt/dev/entities/customers/getnextnumber/)).
A documentação não diz se `vat` ou `number` são únicos na criação — **não
documentado** — embora exista o código de erro genérico 4 («campo deve ser
único»). A unicidade operacional deve continuar a ser regra da OficinaOS.

`POST /v1/customers/update/` atualiza clientes
([update](https://www.moloni.pt/dev/entities/customers/update/)). Regra crítica
para o modelo: se o cliente já estiver referenciado em documentos, **não é
possível alterar o NIF nem o número de cliente; alterações a esses dois campos
são ignoradas sem erro**. Ou seja, uma correção de NIF feita na OficinaOS pode
parecer aceite e não ter efeito no Moloni — a sincronização tem de reler o
cliente e detetar divergência.

Para consumidor ocasional sem identificação, o Moloni cria por defeito um
cliente **Consumidor Final** com contribuinte `999999990`; o suporte oficial
recomenda usá-lo em documentos a desconhecidos e diz também ser possível criar
cliente sem contribuinte na interface
([suporte — Consumidor Final](https://www.moloni.pt/suporte/quando-e-que-posso-usar-a-designacao-de-consumidor-final)).
Como a API marca `vat` como obrigatório no insert, a criação de clientes sem NIF
pela API é **não documentada** e deve ser testada ao vivo.

## 5. Artigos, categorias, preços e stock

### Catálogo e stock atual

- `POST /v1/productCategories/getAll/` lista categorias; `parent_id=0` devolve
  as categorias de topo ([productCategories/getAll](https://www.moloni.pt/dev/products/product-categories/getall/)).
- `POST /v1/products/getAll/` exige `category_id` e devolve os artigos dessa
  categoria, com `product_id`, `type`, `name`, `reference`, `ean`, `price`,
  `stock`, `unit_id`, impostos e stocks por armazém
  ([products/getAll](https://www.moloni.pt/dev/products/products/getall/)).
  Não está documentado se uma categoria inclui automaticamente descendentes —
  **não documentado**; a OficinaOS deve assumir uma chamada por categoria
  escolhida pela loja até prova em contrário.
- `products/getOne` devolve detalhe por `product_id`, incluindo `has_stock`,
  `stock`, `exemption_reason`, impostos, unidade e armazéns
  ([products/getOne](https://www.moloni.pt/dev/products/products/getone/)).
- `products/getModifiedSince` devolve artigos criados/alterados desde uma
  `lastmodified` em UTC ([getModifiedSince](https://www.moloni.pt/dev/products/products/getmodifiedsince/)).
  Não está documentado se um movimento de stock gerado por documento atualiza
  esse timestamp do artigo — **não documentado**, crítico para sincronização.

### Código, unidade e produtos sem controlo de stock

- O código de artigo é `reference` e **tem de ser único**; existe ainda `ean`
  ([products/insert](https://www.moloni.pt/dev/products/products/insert/)).
- As unidades vêm de `measurementUnits/getAll` (`unit_id`, `name`,
  `short_name`) ([measurementUnits/getAll](https://www.moloni.pt/dev/settings/measurement-units/getall/)).
- O campo `has_stock` distingue artigos com gestão de stock. O insert exige
  `has_stock` e `stock`; como o Moloni representa/consome `stock` quando
  `has_stock=0` não é explicado — **não documentado**.
- `type` documenta 1 produto, 2 serviço, 3 outros, 4 impostos/taxas/encargos
  parafiscais.

### Preço de custo

O Moloni guarda preço de custo **por fornecedor** na estrutura `suppliers` do
artigo (`supplier_id` + `cost_price`) e permite atualizá-la em
`products/update` ([products/update](https://www.moloni.pt/dev/products/products/update/)).
Existe ainda `products/getLastCostPrice`, que devolve o **último preço de custo**
obtido do último movimento de entrada, opcionalmente filtrado por fornecedor
([getLastCostPrice](https://www.moloni.pt/dev/products/products/getlastcostprice/)).
Custo médio ou custo corrente único por artigo não aparecem documentados —
**não documentado**. No modelo da OficinaOS, custo médio/margem continuam a ser
cálculo interno; o Moloni pode ser lido como referência de último custo, não
como fonte documentada de custo médio.

### Reserva de stock

Não existe na documentação nenhum objeto ou endpoint de «reserva» de stock. Os
endpoints de stock são movimentos (`productStocks/getAll/insert/update/delete`,
transferências entre armazéns), não reservas
([productStocks/getAll](https://www.moloni.pt/dev/products/product-stocks/getall/),
[productStocks/insert](https://www.moloni.pt/dev/products/product-stocks/insert/)).
A baixa automática acontece ao fechar o documento de venda quando os artigos
têm gestão de stock ([invoiceReceipts/insert](https://www.moloni.pt/dev/documents/invoice-receipts/insert/)).
Portanto: **reserva de stock na API — não documentado/inexistente na superfície
documentada**. A reserva ao juntar uma peça à reparação terá de ser estado da
OficinaOS; o Moloni só confirma a baixa na emissão fechada.

## 6. Documentos de venda: FR, FS, linhas, pagamento e fecho

### Criar fatura-recibo e fatura simplificada

- **Fatura-recibo:** `POST /v1/invoiceReceipts/insert/`
  ([invoiceReceipts/insert](https://www.moloni.pt/dev/documents/invoice-receipts/insert/)).
- **Fatura simplificada:** `POST /v1/simplifiedInvoices/insert/`
  ([simplifiedInvoices/insert](https://www.moloni.pt/dev/documents/simplified-invoices/insert/)).

Campos obrigatórios comuns: `company_id`, `date`, `expiration_date`,
`document_set_id`, `customer_id` e `products`. O Moloni exige sempre um
`customer_id`; para «sem NIF» deve usar-se o Consumidor Final ou outro cliente
sem identificação, mas o comportamento exato da API para clientes sem NIF é
**não documentado** (ver §4).

`status` aceita `0` (rascunho, predefinição) e `1` (fechado). Ao inserir com
`status=1`, o documento fica fechado; a documentação diz que é comunicado à AT
se a empresa tiver essa opção ativa e que o stock é movimentado para artigos com
gestão de stock. Não existe endpoint separado «close». O `update` aceita o campo
`status`, mas o texto não diz explicitamente se a transição de rascunho para
fechado por `update` é permitida nem se é o método canónico de fecho — **não
documentado com certeza**; verificação ao vivo n.º 9
([invoiceReceipts/update](https://www.moloni.pt/dev/documents/invoice-receipts/update/)).
Documentos fechados não podem ser atualizados nem eliminados; rascunhos podem ser
apagados por `delete` ([invoiceReceipts/delete](https://www.moloni.pt/dev/documents/invoice-receipts/delete/)).

A fatura simplificada fechada tem limites legais aplicados pela API: 1000€ para
retalhistas/vendedores ambulantes e 100€ para os restantes; acima disso o insert
fechado falha ([simplifiedInvoices/insert](https://www.moloni.pt/dev/documents/simplified-invoices/insert/)).

Exemplo mínimo conceptual de fatura-recibo fechada:

```json
POST /v1/invoiceReceipts/insert/?access_token=TOKEN&json=true
{
  "company_id": 123,
  "date": "2026-11-30",
  "expiration_date": "2026-11-30",
  "document_set_id": 456,
  "customer_id": 789,
  "our_reference": "ofx:repair:1234",
  "products": [
    {
      "product_id": 111,
      "name": "Serviço de reparação",
      "qty": 1,
      "price": 50.0,
      "taxes": [{"tax_id": 222, "order": 1, "cumulative": 0}]
    }
  ],
  "payments": [
    {"payment_method_id": 333, "date": "2026-11-30 10:30:00", "value": 61.5}
  ],
  "status": 1
}
```

### Linhas, impostos, descontos e margem

Cada linha de `products` aceita `product_id`, `name`, `summary`, `qty`, `price`,
`discount`, `order`, `exemption_reason`, `warehouse_id` e `taxes[].tax_id`,
`value`, `order`, `cumulative`. `product_id`, `name`, `qty` e `price` são
obrigatórios. `discount` é percentagem 0–100. Se a linha não tiver imposto de
tipo IVA, ou tiver IVA de valor zero, `exemption_reason` é obrigatório
([invoiceReceipts/insert](https://www.moloni.pt/dev/documents/invoice-receipts/insert/)).

A documentação não diz se, ao omitir `taxes`, o Moloni aplica automaticamente os
impostos configurados no artigo — **não documentado**. Até confirmar ao vivo, a
integração deve ler os impostos do artigo e enviá-los explicitamente por linha.

**Regime da margem (M13):** o código M13 existe na tabela oficial de motivos —
«Regime da margem de lucro - Bens em segunda mão»
([suporte — tabela de isenções](https://www.moloni.pt/suporte/tabela-de-justificacoes-de-isencao-da-aplicacao-do-iva)) —
e os códigos são listados pela API em `taxExemptions/getAll`
([taxExemptions/getAll](https://www.moloni.pt/dev/global-data/tax-exemptions/getall/)).
No Moloni o motivo é **por linha** (`products[].exemption_reason`), ao contrário
do InvoiceXpress documentado como motivo ao nível do documento. A API transporta
a menção, mas não documenta cálculo algum da margem nem validação contra custo —
**não documentado/inexistente**; o cálculo da margem continua na OficinaOS e
deve ser validado pelo contabilista. A apresentação de faturas mistas no PDF é
verificação ao vivo.

**Descontos:** `discount` por linha é percentagem. Ao nível do documento,
`financial_discount` é documentado como percentagem 0–100 e `special_discount`
como valor monetário. O suporte explica que o «desconto global» é percentagem e
afeta a base tributável, enquanto o «desconto financeiro/acerto» é um valor após
impostos ([desconto global](https://www.moloni.pt/suporte/o-que-e-um-desconto-global),
[desconto financeiro](https://www.moloni.pt/suporte/o-que-e-um-desconto-financeiro)).
A documentação da API não faz explicitamente a correspondência entre estes
campos e as designações atuais «desconto global»/«desconto financeiro» —
**não documentado com certeza**; verificação ao vivo obrigatória.

**Método de pagamento:** FR e FS têm estrutura `payments` com
`payment_method_id`, `date`, `value` e `notes`; os métodos vêm de
`paymentMethods/getAll` ([paymentMethods/getAll](https://www.moloni.pt/dev/settings/payment-methods/getall/)).
Há uma inconsistência documental: a tabela marca `payments` como obrigatório,
mas o texto diz que, se não for enviado, é criado um pagamento automático pelo
total com o método pré-definido do cliente/empresa. Qual dos dois comportamentos
está certo é **não documentado com certeza** — verificação ao vivo.

### Série, ATCUD e QR

A série é escolhida por `document_set_id`; `documentSets/getAll` lista séries e
a série ativa por defeito ([documentSets/getAll](https://www.moloni.pt/dev/settings/document-sets/getall/)).
A comunicação de séries à AT pode ser feita/registada pela API em
`documentSets/ATInsertCode` ou em massa por `ATInsertCodeBulk`
([ATInsertCode](https://www.moloni.pt/dev/settings/document-sets/atinsertcode/),
[ATInsertCodeBulk](https://www.moloni.pt/dev/settings/document-sets/atinsertcodebulk/)).
Os tipos de documento e códigos SAFT vêm de `documents/getAllDocumentTypes`
([getAllDocumentTypes](https://www.moloni.pt/dev/documents/documents/getalldocumenttypes/)).

No detalhe normal do documento (`documents/getOne` e endpoints por tipo), o
schema documenta `rsa_hash` e `hash_control`, mas **não documenta `atcud` nem
QR** ([documents/getOne](https://www.moloni.pt/dev/documents/documents/getone/)).
Curiosamente, o schema expandido de `documents/getByMBReference` inclui um campo
`atcud` ([getByMBReference](https://www.moloni.pt/dev/documents/documents/getbymbreference/)).
Não há endpoint/campo documentado para QR code — **não documentado**. A presença
de ATCUD/QR no PDF e a sua exposição no detalhe normal são verificações ao vivo.

### PDF, email, anulação e notas de crédito

**PDF:** `POST /v1/documents/getPDFLink/` devolve `{url}` para download. Só
podem ser pedidos documentos que já não estejam em rascunho. O campo opcional
`signed` controla se o PDF é assinado; os valores exatos aceites não são
explicados — **não documentado**
([getPDFLink](https://www.moloni.pt/dev/documents/documents/getpdflink/)).
Não há endpoint documentado que devolva o binário diretamente; a API devolve um
link.

**Email:** a página de endpoints diz listar «todos os Grupos e Classes
disponíveis na versão atual (v1)» e nela não aparece nenhum endpoint de envio de
documentos por email ([endpoints](https://www.moloni.pt/dev/endpoints/)).
A interface web do Moloni permite enviar documentos por email
([suporte](https://www.moloni.pt/suporte/posso-enviar-documentos-por-e-mail-aos-meus-clientes-e-fornecedores)),
mas na API é **não documentado**. Contingência: a OficinaOS envia o email com o
PDF obtido por `getPDFLink`, usando o seu próprio canal, ou regista esta como
limitação funcional face ao InvoiceXpress.

**Anulação:** `POST /v1/documents/documentCancel/` coloca um documento em
`status=2` (anulado), com `document_id` e `observation`. Restrições documentadas:
tem de estar fechado (`status=1`), não pode estar pendente de comunicação à AT,
não pode ter código AT associado, não pode ter dado origem a documentos e o tipo
tem de permitir anulação ([documentCancel](https://www.moloni.pt/dev/documents/documents/documentcancel/)).
Existe também `documentDraft` para voltar de fechado a rascunho sob restrições
semelhantes ([documentDraft](https://www.moloni.pt/dev/documents/documents/documentdraft/)).
O efeito da anulação no stock não está descrito — **não documentado**.

**Nota de crédito:** `POST /v1/creditNotes/insert/`. Salvo rappel, é obrigatório
associar documentos (`associated_documents`) e indicar em cada artigo
`related_id`, correspondente ao `document_product_id` da linha original. A API
valida que o total da NC não excede o valor conciliado, que há quantidade
disponível e que o preço não é superior ao do documento original
([creditNotes/insert](https://www.moloni.pt/dev/documents/credit-notes/insert/)).
Ao fechar, os stocks «serão movimentados», mas o sentido exato do movimento não
é explicitado — **não documentado**.

Lacuna documental importante: o changelog diz que `document_product_id` passou a
ser devolvido nos `getOne` com artigos e que `related_id` passou a ser
obrigatório ([changelog — NC e related_id](https://www.moloni.pt/changelog/api/versao-1-24/indicacao-dos-artigos-associados-na-emissao-de-uma-nota-de-credito)),
mas o schema atual de `invoiceReceipts/getOne` e `documents/getOne` não lista
`document_product_id`; só o schema de `getByMBReference` o mostra. Obter esse ID
de forma fiável é verificação ao vivo crítica.

## 7. Impostos e motivos de isenção

`POST /v1/taxes/getAll/` lista as taxas/impostos disponíveis **na conta da
empresa** e aceita filtros por `country_id`, `fiscal_zone`, `value`, `type` e
`active_by_default`. A resposta traz `tax_id`, `name`, `value`, `saft_type`,
`vat_type`, `fiscal_zone`, `active_by_default` e `exemption_reason`
([taxes/getAll](https://www.moloni.pt/dev/settings/tax-fees/getall/)).
As zonas fiscais de um país vêm de `fiscalZones/getAll`
([fiscalZones/getAll](https://www.moloni.pt/dev/global-data/fiscal-zones/getall/)).

Portanto, as taxas 23/22/16 % por região **não são uma tabela fixa documentada
da API**; a integração deve ler as taxas configuradas na empresa e filtrar por
`fiscal_zone`/`value`. A seleção correta por região/artigo/cliente é regra da
OficinaOS, com validação ao vivo. Os motivos de isenção são globais e vêm de
`taxExemptions/getAll` com `code`, `name`, `description` e `visibility`
([taxExemptions/getAll](https://www.moloni.pt/dev/global-data/tax-exemptions/getall/)).

## 8. Idempotência e prevenção de documentos duplicados

Não há header nem campo de idempotência documentado equivalente a
`Idempotency-Key`/`proprietary_uid` — **não documentado/inexistente**. Os
documentos têm `our_reference` e `your_reference` livres no insert, e
`documents/getAll`/`getOne` aceitam esses campos como filtros
([documents/getAll](https://www.moloni.pt/dev/documents/documents/getall/),
[documents/getOne](https://www.moloni.pt/dev/documents/documents/getone/)).

Mitigação possível, não garantia absoluta:

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:fdbc29cd116d336a41f11c2714936f0c2da00c29acd719d7376238717652a976 -->

1. Antes da primeira tentativa, procurar `documents/getAll` por
   `our_reference="ofx:<entidade>:<id>"` e pelo tipo/série pretendidos. Se
   encontrar o documento correspondente, associá-lo à emissão local e não emitir
   outro.
2. Verificar no estado local da emissão/outbox da OficinaOS se já existe uma
   tentativa anterior com a mesma referência. Se existir sem resultado
   confirmado, não emitir: a emissão fica indeterminada e exige reconciliação.
   Se não existir, gravar a nova tentativa antes de enviar o pedido e só então
   emitir com esse `our_reference`.
3. Se o pedido falhar com timeout/erro de rede, procurar pela referência.
   Se encontrar o documento correspondente, associá-lo à emissão local.
   Uma pesquisa sem resultados deixa o estado da emissão **indeterminado**.
   Reconciliar a emissão com o Moloni e só repetir o pedido se a
   reconciliação confirmar que o pedido original não foi aceite.
4. Serializar a emissão por reparação/venda na OficinaOS para evitar duas
   emissões concorrentes.

<!-- /coderabbit-ai-generated:v1 -->

A documentação não garante unicidade de `our_reference`, correspondência exata
do filtro nem consistência imediata após o insert — tudo **não documentado**.
Resta sempre uma janela de corrida/duplicado que deve aparecer no relatório de
controlo.

## 9. Sentido inverso: webhooks ou alterações desde uma data

A página oficial diz listar todos os grupos e classes da API v1 e não inclui
webhooks nem subscrições de eventos ([endpoints](https://www.moloni.pt/dev/endpoints/)).
Em compensação — e ao contrário do InvoiceXpress — existem endpoints
`getModifiedSince`:

- documentos criados/alterados desde `lastmodified`:
  `documents/getModifiedSince`, também disponível nos endpoints específicos
  ([documents/getModifiedSince](https://www.moloni.pt/dev/documents/documents/getmodifiedsince/));
- clientes criados/alterados:
  `customers/getModifiedSince` ([customers/getModifiedSince](https://www.moloni.pt/dev/entities/customers/getmodifiedsince/));
- artigos criados/alterados:
  `products/getModifiedSince` ([products/getModifiedSince](https://www.moloni.pt/dev/products/products/getmodifiedsince/)).

Todos paginam no máximo 50 resultados por chamada. Para documentos, o filtro
traz `document_id`, tipo, série, número, data, referências, entidade, totais e
`status`, suficiente para detetar documentos emitidos/anulados no Moloni. O
formato UTC é explicitado no endpoint de produtos, mas não no de documentos ou
clientes — **não documentado**. Também não está documentado se mudanças só de
pagamento/conciliação atualizam `lastmodified`, nem se eliminações aparecem —
**não documentado**. Para stock, o ponto frágil é saber se uma venda/compra que
movimenta stock também marca o artigo como modificado; sem isso, a OficinaOS tem
de refrescar por categoria ou por IDs conhecidos.

## 10. Compras e entradas de stock

Documentos de fornecedor existem na API. Em particular,
`POST /v1/supplierInvoices/insert/` insere fatura de fornecedor com `supplier_id`,
linhas, impostos, descontos e `status`; ao fechar, movimenta stock dos artigos
com gestão de stock ([supplierInvoices/insert](https://www.moloni.pt/dev/documents/supplier-invoices/insert/)).
`getAll` e `update` existem na mesma classe
([supplierInvoices/getAll](https://www.moloni.pt/dev/documents/supplier-invoices/getall/)).

Duas notas relevantes para o plano de faturas de fornecedor:

1. Ao contrário da área de cliente, inserir fatura de fornecedor pela API
   **não atualiza os preços de compra desse fornecedor nos artigos**; a
   documentação manda usar `products/update` para isso.
2. Também é possível inserir movimentos manuais por
   `productStocks/insert` (`product_id`, `movement_date`, `qty`, `warehouse_id`,
   `notes`) ([productStocks/insert](https://www.moloni.pt/dev/products/product-stocks/insert/)).
   O sinal/validação de quantidades negativas não está explicado — **não
   documentado** — e não deve ser usado como pseudo-reserva sem teste e decisão
   explícita.

## 11. Sandbox, conta de testes e comunicação à AT

Existe uma **Sandbox/Moloni API Explorer** em
`https://api.moloni.pt/sandbox/explorer.php`, destinada a testar todas as classes
e métodos em ambiente controlado ([sandbox](https://www.moloni.pt/dev/sandbox/)).
Qualquer developer com conta ativa pode autenticar-se, mas o login tem de ter
acesso à conta de demonstração; se não tiver, a documentação manda pedir acesso a
`apoio@moloni.pt` indicando o email do login.

Respostas separadas:

- **Existe sandbox?** Sim, o Moloni API Explorer.
- **A conta gratuita de 30 dias tem API?** A página de planos permite experimentar
  qualquer plano por 30 dias e o plano Flex inclui API, mas a documentação não diz
  se há restrições no trial — **não documentado com certeza**
  ([planos](https://www.moloni.pt/planos/), [introdução API](https://www.moloni.pt/dev/)).
- **Os documentos dessa conta/sandbox são comunicados à AT?** A API diz que um
  documento fechado é comunicado «caso a empresa tenha essa opção ativa»
  ([invoiceReceipts/insert](https://www.moloni.pt/dev/documents/invoice-receipts/insert/)).
  A documentação da sandbox não diz se a conta de demonstração está isolada da AT
  nem se os documentos de trial são comunicados — **não documentado**. Nunca
  assumir isolamento; testar com NIF/séries de teste e confirmar com o suporte ou
  em conta controlada.

## 12. Como ligar uma conta de testes

Passos exatos para o dono, sem partilhar credenciais com ninguém:

1. Entrar na Área de Cliente Moloni da conta de testes em
   [https://www.moloni.pt/ac/](https://www.moloni.pt/ac/).
2. Confirmar que a empresa de testes está num plano/trial com API. Se houver
   escolha de plano, escolher **Flex**, porque é o plano onde a página oficial
   lista «API e sites de E-commerce».
3. Ir a **Configurações → Developers → Configuração de conta e API**
   ([documentação oficial](https://www.moloni.pt/dev/criar-uma-conta/)).
4. Ativar **Ativar API**.
5. Em **Developer ID**, escolher um identificador único, por exemplo
   `oficinaos-dev-<nome-da-loja>` se o simples `oficinaos` estiver ocupado.
6. Em **URI de Resposta (Callback)**, registar o callback local previsto para a
   futura integração, por exemplo
   `http://localhost:4000/api/invoicing/moloni/callback`. Este caminho é uma
   convenção proposta para o teste manual, ainda não existe código; o URI usado
   na autorização e na troca do código tem de ser exatamente este callback
   registado. Se mais tarde for escolhida a aplicação OAuth única na Cloud,
   esse fluxo usará um registo/callback próprio em `cloud.oficinaos.app`
   (decisão em aberto, ver §17).
7. Clicar em **Atualizar** e copiar/guardar localmente a **Chave Secreta**
   (`client_secret`). Não enviar password nem Client Secret ao Devin nem os
   escrever em tickets/PRs.
8. Pedir acesso à conta de demonstração da sandbox se a conta não aparecer no
   login: email para `apoio@moloni.pt` com o email do login, conforme a
   [documentação da sandbox](https://www.moloni.pt/dev/sandbox/).
9. Fazer o fluxo OAuth web manualmente, porque a rota de callback ainda não
   existe:

   1. Abrir no browser da loja o URL abaixo, substituindo `<developer-id>` pelo
      Developer ID registado:

      ```text
      https://www.moloni.pt/ac/root/oauth/?response_type=code&client_id=<developer-id>&redirect_uri=http%3A%2F%2Flocalhost%3A4000%2Fapi%2Finvoicing%2Fmoloni%2Fcallback
      ```

   2. Entrar na conta de testes e autorizar a aplicação.
   3. O browser deve falhar ao abrir `localhost:4000`, porque ainda não há
      servidor nessa rota. Mesmo assim, copiar o URL completo da barra de
      endereço e extrair o parâmetro `code`.
   4. Num terminal local da loja, trocar o código por tokens com este script
      completo (cria um script num diretório temporário privado, aborta se a
      preparação falhar, executa-o e apaga-o; os valores são pedidos
      interativamente e não é preciso editar nada):

      ```bash
      (
      set -e
      DIR=$(mktemp -d "$HOME/.moloni-oauth-test.XXXXXX")
      trap 'rm -f "$DIR/oauth.py"; rmdir "$DIR"' EXIT
      cat > "$DIR/oauth.py" <<'PY'
      import getpass
      import os
      import pathlib
      import urllib.parse
      import urllib.request

      client_id = input("Developer ID: ")
      client_secret = getpass.getpass("Chave secreta: ")
      code = input("Código de autorização: ")
      params = {
          "grant_type": "authorization_code",
          "client_id": client_id,
          "client_secret": client_secret,
          "redirect_uri": "http://localhost:4000/api/invoicing/moloni/callback",
          "code": code,
      }
      url = "https://api.moloni.pt/v1/grant/?" + urllib.parse.urlencode(params)
      response = urllib.request.urlopen(url, timeout=30).read().decode("utf-8")
      out = pathlib.Path.home() / ".moloni-test-tokens.json"
      fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
      os.fchmod(fd, 0o600)
      with os.fdopen(fd, "w", encoding="utf-8") as f:
          f.write(response)
      print(f"Tokens guardados em {out}")
      PY
      python3 "$DIR/oauth.py"
      )
      ```

      O `getpass` evita eco e histórico com a Chave Secreta; ao contrário de uma
      linha `curl` com valores substituídos, os segredos não aparecem nos
      argumentos do processo e caracteres como aspas ou barras não precisam de
      escape manual. `mktemp -d` cria o diretório com modo `700`, `set -e`
      impede a execução de um script incompleto e o `trap` apaga-o mesmo se
      `python3` falhar. A resposta fica em `~/.moloni-test-tokens.json` com
      modo `600`, mesmo quando o ficheiro já existia, fora do repositório.

   5. Guardar `access_token` e `refresh_token` apenas num ficheiro local fora do
      repositório. Não copiar comandos com valores reais para tickets, PRs ou
      sessões partilhadas.

   Alternativa manual, apenas para exploração isolada e nunca como desenho
   final, porque expõe a password da conta à aplicação/terminal:

   ```bash
   (
   set -e
   DIR=$(mktemp -d "$HOME/.moloni-oauth-test.XXXXXX")
   trap 'rm -f "$DIR/oauth.py"; rmdir "$DIR"' EXIT
   cat > "$DIR/oauth.py" <<'PY'
   import getpass
   import os
   import pathlib
   import urllib.parse
   import urllib.request

   client_id = input("Developer ID: ")
   client_secret = getpass.getpass("Chave secreta: ")
   username = input("Email da conta de testes: ")
   password = getpass.getpass("Password da conta de testes: ")
   params = {
       "grant_type": "password",
       "client_id": client_id,
       "client_secret": client_secret,
       "username": username,
       "password": password,
   }
   url = "https://api.moloni.pt/v1/grant/?" + urllib.parse.urlencode(params)
   response = urllib.request.urlopen(url, timeout=30).read().decode("utf-8")
   out = pathlib.Path.home() / ".moloni-test-tokens.json"
   fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
   os.fchmod(fd, 0o600)
   with os.fdopen(fd, "w", encoding="utf-8") as f:
       f.write(response)
   print(f"Tokens guardados em {out}")
   PY
   python3 "$DIR/oauth.py"
   )
   ```

10. Com o access token, chamar `companies/getAll`, escolher a empresa de testes
    e guardar o `company_id` na configuração local da OficinaOS.
11. Usar o [Moloni API Explorer](https://api.moloni.pt/sandbox/explorer.php) para
    as verificações abaixo antes de implementar o conector.

## 13. Dez verificações ao vivo

Perguntas que a documentação não fecha com certeza. Cada verificação deve produzir
evidência curta (pedido/resposta ou PDF) num relatório de testes posterior:

1. **Trial + sandbox:** uma conta trial Flex consegue ativar a API e entrar no
   Explorer? A conta de demonstração aparece sem pedido ao suporte?
2. **Isolamento fiscal:** ao fechar FR/FS na sandbox ou na trial, o documento é
   comunicado à AT ou há ambiente/séries claramente fictícias? Que ATCUD recebe?
3. **Clientes:** `getByVat` é exato ou parcial? `insert` impõe unicidade de
   `vat` e/ou `number`? `getBySearch` confirma-se que não encontra telefone?
4. **Consumidor final:** qual é o `customer_id` do Consumidor Final? A API cria
   cliente sem NIF apesar de `vat` constar como obrigatório? Uma FS emitida com
   esse cliente sai sem NIF válido no PDF?
5. **Categorias e stock:** `products/getAll?category_id=X` inclui subcategorias
   ou só artigos diretos? Em artigos com `has_stock=0`, o que vale `stock` e os
   documentos movimentam alguma coisa?
6. **Sincronização de stock:** uma venda fechada ou um `productStocks/insert`
   faz o artigo aparecer em `products/getModifiedSince`? Se não aparecer, qual é
   o custo de refrescar as categorias escolhidas?
7. **Impostos e margem:** ao omitir `taxes` numa linha, o Moloni usa os impostos
   do artigo ou grava a linha sem imposto? Como sai no PDF uma linha M13 misturada
   com linhas de IVA normal?
8. **Descontos e pagamentos:** confirmar o significado real de
   `financial_discount` vs `special_discount`, arredondamentos, e se `payments`
   é obrigatório apesar do texto dizer que há pagamento automático.
9. **Fecho e reenvio:** `update` de rascunho com `status=1` fecha e movimenta
   stock uma única vez? Um retry do mesmo `insert` com o mesmo `our_reference`
   duplica o documento? Após timeout, o documento fica imediatamente pesquisável?
10. **NC/ATCUD/QR/email:** `document_product_id` aparece mesmo em
    `invoiceReceipts/getOne` ou `documents/getOne`? O detalhe expõe `atcud`? O
    PDF inclui QR/ATCUD? Existe algum endpoint `sendEmail` funcional apesar de
    não constar da lista oficial?

## 14. Tabela «pergunta → resposta → link»

| Pergunta | Resposta curta | Link oficial |
|---|---|---|
| Fluxos OAuth suportados? | Authorization code (web, recomendado) e password grant (nativo) | [autenticação](https://www.moloni.pt/dev/autenticacao/) |
| Duração/renovação de tokens? | Access 1 h; refresh 14 dias; refresh devolve novo par | [autenticação](https://www.moloni.pt/dev/autenticacao/) |
| Registo da aplicação? | Configurações → Developers → Configuração de conta e API; Developer ID + callback geram Client Secret | [criar conta](https://www.moloni.pt/dev/criar-uma-conta/) |
| Como escolher `company_id`? | `companies/getAll` lista empresas acessíveis; o ID vai em cada pedido | [companies/getAll](https://www.moloni.pt/dev/company/company/getall/) |
| Limites de pedidos? | 10/s ou 200/min; resposta a excesso não documentada | [PUA](https://www.moloni.pt/legal/?file=utilizacao-aceitavel) |
| Formato de erros? | Auth: HTTP 400 `{error,error_description}`; dados: array de códigos, opcionalmente verbal | [controlo de erros](https://www.moloni.pt/dev/controlo-de-erros/) |
| Procurar cliente por NIF? | `customers/getByVat`; exatidão não documentada | [getByVat](https://www.moloni.pt/dev/entities/customers/getbyvat/) |
| Procurar por telefone? | Não documentado; `getBySearch` só número, contribuinte e nome | [getBySearch](https://www.moloni.pt/dev/entities/customers/getbysearch/) |
| Criar/atualizar clientes? | `customers/insert` e `customers/update` | [insert](https://www.moloni.pt/dev/entities/customers/insert/), [update](https://www.moloni.pt/dev/entities/customers/update/) |
| Mudar NIF com documentos? | NIF e número são ignorados sem erro se o cliente já estiver em documentos | [update](https://www.moloni.pt/dev/entities/customers/update/) |
| Código do cliente? | Campo `number`; `getNextNumber` sugere o próximo | [getNextNumber](https://www.moloni.pt/dev/entities/customers/getnextnumber/) |
| Listar produtos por categoria? | `products/getAll` exige `category_id`; descendentes não documentado | [products/getAll](https://www.moloni.pt/dev/products/products/getall/) |
| Ler stock atual? | `stock` global e `warehouses[].stock` em produtos | [products/getOne](https://www.moloni.pt/dev/products/products/getone/) |
| Preço de custo? | Por fornecedor no artigo + último custo por endpoint; custo médio não documentado | [getLastCostPrice](https://www.moloni.pt/dev/products/products/getlastcostprice/) |
| Unidades e códigos? | `measurementUnits/getAll`; `reference` único e `ean` | [units](https://www.moloni.pt/dev/settings/measurement-units/getall/), [insert](https://www.moloni.pt/dev/products/products/insert/) |
| Produtos sem stock? | `has_stock`; representação exata de stock nesses artigos não documentada | [products/insert](https://www.moloni.pt/dev/products/products/insert/) |
| Reserva de stock? | Não documentado/inexistente; há apenas movimentos | [productStocks](https://www.moloni.pt/dev/products/product-stocks/) |
| Criar FR/FS? | `invoiceReceipts/insert` e `simplifiedInvoices/insert` | [FR](https://www.moloni.pt/dev/documents/invoice-receipts/insert/), [FS](https://www.moloni.pt/dev/documents/simplified-invoices/insert/) |
| Rascunho vs fechado? | `status=0` rascunho, `status=1` fechado no insert; fechar um rascunho por update não está confirmado | [FR update](https://www.moloni.pt/dev/documents/invoice-receipts/update/) |
| Linhas e M13? | `products[]` com `product_id`, qty, price, discount, taxes e `exemption_reason`; M13 existe | [FR insert](https://www.moloni.pt/dev/documents/invoice-receipts/insert/), [isenções](https://www.moloni.pt/suporte/tabela-de-justificacoes-de-isencao-da-aplicacao-do-iva) |
| Desconto global? | `financial_discount` percentual e `special_discount` monetário; correspondência terminológica a validar | [FR insert](https://www.moloni.pt/dev/documents/invoice-receipts/insert/), [desconto global](https://www.moloni.pt/suporte/o-que-e-um-desconto-global) |
| Método de pagamento? | Estrutura `payments` com `payment_method_id`; métodos em `paymentMethods/getAll` | [paymentMethods](https://www.moloni.pt/dev/settings/payment-methods/getall/) |
| Série? | `document_set_id`; séries em `documentSets/getAll` | [documentSets](https://www.moloni.pt/dev/settings/document-sets/getall/) |
| ATCUD/QR? | ATCUD só aparece no schema de `getByMBReference`; QR não documentado | [getByMBReference](https://www.moloni.pt/dev/documents/documents/getbymbreference/) |
| PDF? | `documents/getPDFLink` devolve URL; só documentos não-rascunho | [getPDFLink](https://www.moloni.pt/dev/documents/documents/getpdflink/) |
| Enviar por email? | Não documentado na API v1 | [endpoints](https://www.moloni.pt/dev/endpoints/) |
| Anular? | `documents/documentCancel`, com restrições | [documentCancel](https://www.moloni.pt/dev/documents/documents/documentcancel/) |
| Nota de crédito? | `creditNotes/insert` com associação e `related_id` por linha | [creditNotes](https://www.moloni.pt/dev/documents/credit-notes/insert/) |
| Listar taxas e isenções? | `taxes/getAll` por empresa; `taxExemptions/getAll` global | [taxes](https://www.moloni.pt/dev/settings/tax-fees/getall/), [exemptions](https://www.moloni.pt/dev/global-data/tax-exemptions/getall/) |
| Idempotência? | Não documentada; mitigar com `our_reference` + consulta | [documents/getAll](https://www.moloni.pt/dev/documents/documents/getall/) |
| Webhooks? | Não constam da API; há `getModifiedSince` | [endpoints](https://www.moloni.pt/dev/endpoints/), [docs modified](https://www.moloni.pt/dev/documents/documents/getmodifiedsince/) |
| Compras/entradas stock? | `supplierInvoices/insert` fecha e movimenta stock; manual por `productStocks/insert` | [supplierInvoices](https://www.moloni.pt/dev/documents/supplier-invoices/insert/), [productStocks](https://www.moloni.pt/dev/products/product-stocks/insert/) |
| Sandbox? | Sim, Moloni API Explorer; precisa acesso à conta de demonstração | [sandbox](https://www.moloni.pt/dev/sandbox/) |
| Trial de 30 dias tem API? | Não documentado com certeza; Flex é o plano que lista API | [planos](https://www.moloni.pt/planos/) |
| Documentos de teste vão à AT? | Não documentado para sandbox/trial; em produção fecha e comunica se a opção estiver ativa | [FR insert](https://www.moloni.pt/dev/documents/invoice-receipts/insert/) |

## 15. Riscos e lacunas para o modelo decidido

1. **Sem reserva de stock no Moloni.** A reserva da peça tem de viver na
   OficinaOS. O Moloni só baixa stock ao fechar a fatura; entre reserva e
   emissão pode haver rutura ou stock negativo/validação desconhecida.
2. **Sem idempotência de criação.** Um retry após timeout pode duplicar documento.
   `our_reference` ajuda a reconciliar, mas não é constraint documentada.
3. **Procura por telefone inexistente.** O balcão não pode depender de lookup
   direto por telefone no Moloni; precisa de índice local sincronizado ou scan
   paginado.
4. **NIF bloqueado silenciosamente em clientes com documentos.** Atualizações ao
   NIF são ignoradas sem erro; a OficinaOS tem de reler e avisar/criar estratégia
   de correção.
5. **Email por API não documentado.** Perde-se paridade com InvoiceXpress; a
   contingência é envio pela OficinaOS ou limitação explícita.
6. **Custo médio não documentado.** O Moloni tem custo por fornecedor/último
   custo, não uma fonte documentada de custo médio. Margens continuam a ser
   cálculo da OficinaOS.
7. **Sincronização incremental incompleta para stock.** Há `getModifiedSince`,
   mas não está provado que movimentos de stock marquem artigos; pode ser
   necessário refresh por categoria.
8. **Inconsistências documentais.** `payments` aparece obrigatório mas o texto
   descreve default automático; `document_product_id` é exigido para NC mas não
   consta dos schemas normais de `getOne`; a página de FR contém texto que fala
   em fatura simplificada. Estas lacunas obrigam a testes antes de implementar.
9. **ATCUD/QR pouco expostos.** A API não documenta campos completos de ATCUD/QR
   nem endpoint binário de PDF; reconciliação fiscal por dados pode ficar
   limitada.
10. **Tokens no URL.** O desenho oficial usa `access_token` na query string;
    logs, proxies e error reporting da OficinaOS têm de redigir esse parâmetro.
11. **Refresh token de 14 dias.** Uma loja inativa ou falha de renovação pode
    exigir reautenticação humana; o conector deve tratar esse estado sem perder
    fila de emissão.
12. **Plano e isolamento de testes incertos.** API depende de plano; trial e
    comunicação à AT em testes não estão fechados documentalmente.
13. **Moloni v1 vs Moloni ON.** São produtos/APIs distintos. Antes de
    implementar ou ativar uma loja, a OficinaOS tem de identificar qual deles a
    loja usa; o mapeamento deste documento só serve a API v1 de `moloni.pt/dev`.

## 16. Proposta de interface comum `InvoicingProvider`

Objetivo: uma interface orientada às necessidades da OficinaOS, não uma cópia de
nenhuma das APIs. Capacidades opcionais devem ser declaradas (`capabilities`)
para não fingir paridade onde ela não existe — por exemplo stock no InvoiceXpress
ou email no Moloni.

```ts
type ProviderId = "invoicexpress" | "moloni";

type ProviderCapabilities = {
  customers: boolean;
  productCatalog: boolean;
  stock: boolean;
  supplierInvoices: boolean;
  sendEmail: boolean;
  nativeIdempotency: boolean;
  modifiedSince: boolean;
};

interface InvoicingProvider {
  readonly provider: ProviderId;
  readonly capabilities: ProviderCapabilities;

  testConnection(): Promise<{ ok: boolean; accountLabel?: string; error?: string }>;
  listCompanies?(): Promise<Array<{ externalId: string; name: string; vat?: string }>>;

  findCustomerByVat(vat: string): Promise<ExternalCustomer | null>;
  findCustomerByPhone?(phone: string): Promise<ExternalCustomer[]>;
  searchCustomers(query: string): Promise<ExternalCustomer[]>;
  upsertCustomer(input: CustomerUpsertInput): Promise<ExternalCustomer>;
  listCustomersModifiedSince?(since: string, cursor?: string): Promise<Page<ExternalCustomer>>;

  listProductCategories?(): Promise<ExternalCategory[]>;
  listProductsByCategory?(categoryExternalId: string, cursor?: string): Promise<Page<ExternalProduct>>;
  getProduct?(externalId: string): Promise<ExternalProduct | null>;
  listProductsModifiedSince?(since: string, cursor?: string): Promise<Page<ExternalProduct>>;

  listTaxes(): Promise<ExternalTax[]>;
  listTaxExemptions(): Promise<ExternalTaxExemption[]>;
  listDocumentSeries(documentKind: DocumentKind): Promise<ExternalDocumentSeries[]>;
  listPaymentMethods(): Promise<ExternalPaymentMethod[]>;

  createDocument(input: CreateInvoiceInput): Promise<ExternalDocument>;
  finalizeDocument?(externalId: string): Promise<ExternalDocument>;
  getDocument(externalId: string, kind: DocumentKind): Promise<ExternalDocument>;
  findDocumentsByReference(reference: string): Promise<ExternalDocument[]>;
  listDocumentsModifiedSince?(since: string, cursor?: string): Promise<Page<ExternalDocument>>;
  cancelDocument(externalId: string, reason: string): Promise<ExternalDocument>;
  createCreditNote(input: CreateCreditNoteInput): Promise<ExternalDocument>;

  getDocumentPdf(externalId: string, kind: DocumentKind): Promise<{ url?: string; bytes?: Uint8Array }>;
  sendDocumentByEmail?(externalId: string, kind: DocumentKind, message: EmailMessageInput): Promise<void>;

  createSupplierInvoice?(input: CreateSupplierInvoiceInput): Promise<ExternalDocument>;
}
```

Notas de desenho:

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:e707c619aa69bbb2ad3cff66b6f2b3bb0e62a4faa7f29e704785832dd34eda0a -->

- `CreateInvoiceInput` deve transportar linhas canónicas com `productExternalId`,
  descrição, quantidade, preço, desconto, taxa externa ou motivo de isenção,
  desconto global, série, tipo (`invoice_receipt`/`simplified_invoice`/`invoice`),
  cliente externo, pagamentos e `reference` idempotente da OficinaOS.
- `ExternalDocument` deve guardar sempre `externalId`, tipo, série, número,
  estado, totais, referência, URL/PDF quando existir, e campos fiscais crus
  (`atcud`, hash) quando o fornecedor os expuser.
- `nativeIdempotency=true` no InvoiceXpress: a chave documentada para criar
  documentos é [`proprietary_uid`](https://docs.invoicexpress.com/v2/invoices).
  O header [`Idempotency-Key`](https://docs.invoicexpress.com/v3/invoices/createv3documentpartialpayment)
  aplica-se a pagamentos parciais na v3, não à criação de faturas.
  No Moloni, `nativeIdempotency=false`. O outbox da OficinaOS usa `reference`
  em ambos, mas só como mitigação no Moloni.
- `stock` e `supplierInvoices` são capacidades do Moloni; o adaptador
  InvoiceXpress pode implementar catálogo básico de itens mas deve declarar
  `stock:false`.
- Autenticação/configuração fica fora da interface: API key no InvoiceXpress;
  OAuth + `company_id` no Moloni.

<!-- /coderabbit-ai-generated:v1 -->

### Mapeamento método → endpoints

A coluna InvoiceXpress reflete a integração atual em
`server/services/invoicing.service.ts`: API **v2** no host
`https://<conta>.app.invoicexpress.com`, com paths como `/clients.json` e
`api_key` na query string. Quando há um equivalente v3 relevante, aparece entre
parênteses como `(v3: …)`. «Não usado hoje» significa que a integração atual
não faz essa chamada — não significa necessariamente que o InvoiceXpress não a
ofereça.

| Método comum | InvoiceXpress | Moloni |
|---|---|---|
| `testConnection` | validação atual por `GET /clients.json?per_page=1` (v3: `GET /api/v3/accounts`) | `POST /v1/companies/getOne/` |
| `listCompanies` | não aplicável; a API key já identifica a conta | `POST /v1/companies/getAll/` |
| `findCustomerByVat` | não usado hoje; a v2 usada pela integração só procura por código com `GET /clients/find-by-code.json?client_code=…` (v3: `GET /api/v3/clients?term=<nif>` + validação exata local) | `POST /v1/customers/getByVat/` |
| `findCustomerByPhone` | não usado/documentado hoje; nem a v2 nem o `term` documentado da v3 incluem telefone com certeza | **sem endpoint documentado**; scan de `customers/getAll` ou índice local |
| `searchCustomers` | não usado hoje como pesquisa geral; a integração só usa procura por código em `GET /clients/find-by-code.json?client_code=…`. A v2 tem `GET /clients/find-by-name.json`, mas exige o nome completo e não faz pesquisa parcial; para pesquisa parcial em v2 é preciso listar clientes e filtrar localmente (v3: `GET /api/v3/clients?term=…`, com validação exata local) | `POST /v1/customers/getBySearch/` |
| `upsertCustomer` | `POST /clients.json` / `PUT /clients/{id}.json` (v3: `POST /api/v3/clients` / `PUT /api/v3/clients/{id}`) | `POST /v1/customers/insert/` / `POST /v1/customers/update/` |
| `listCustomersModifiedSince` | não usado/documentado; alternativa é listagem paginada da v2/v3 | `POST /v1/customers/getModifiedSince/` |
| `listProductCategories` | não aplicável/não usado hoje | `POST /v1/productCategories/getAll/` |
| `listProductsByCategory` | não usado hoje; a integração cria/atualiza itens implicitamente pelo `name` das linhas (v3: `GET /api/v3/items`, sem filtro de categoria comparável documentado) | `POST /v1/products/getAll/` com `category_id` |
| `getProduct` | não usado hoje (v3: `GET /api/v3/items/{id}`) | `POST /v1/products/getOne/` |
| `listProductsModifiedSince` | não usado/documentado | `POST /v1/products/getModifiedSince/` |
| `listTaxes` | não usado hoje; a integração envia a taxa configurada por nome, ex. `IVA23` (v3: `GET /api/v3/taxes`) | `POST /v1/taxes/getAll/` |
| `listTaxExemptions` | não usado hoje; a investigação IX documenta códigos/motivos, não um endpoint de listagem usado pela integração | `POST /v1/taxExemptions/getAll/` |
| `listDocumentSeries` | não usado hoje; a integração usa a série predefinida da conta (v3: `GET /api/v3/sequences`) | `POST /v1/documentSets/getAll/` |
| `listPaymentMethods` | não usado hoje; FR v2 fica liquidada na finalização, sem método configurável na emissão atual | `POST /v1/paymentMethods/getAll/` |
| `createDocument` FR/FS | `POST /invoice_receipts.json` ou `POST /simplified_invoices.json`, com `proprietary_uid` (v3: `POST /api/v3/invoice_receipts` ou `POST /api/v3/simplified_invoices`) | `POST /v1/invoiceReceipts/insert/` ou `POST /v1/simplifiedInvoices/insert/` |
| `finalizeDocument` | `PUT /{type}/{id}/change-state.json` com `{"invoice":{"state":"finalized"}}` (v3: mesmo caminho sob `/api/v3`, mas a chave do corpo é o singular do tipo) | transição rascunho→fechado por `update` com `status=1` não confirmada documentalmente |
| `getDocument` | `GET /{type}/{id}.json` (v3: `GET /api/v3/{invoices-type}/{id}`) | `POST /v1/documents/getOne/` ou endpoint específico `getOne` |
| `findDocumentsByReference` | hoje `GET /{type}.json?per_page=50&page=1` e comparação local de `proprietary_uid`/`reference` (v3: `GET /api/v3/invoices?reference=…`) | `POST /v1/documents/getAll/` com `our_reference`/`your_reference` |
| `listDocumentsModifiedSince` | não usado/documentado; alternativa é polling por janela e refresh por IDs | `POST /v1/documents/getModifiedSince/` |
| `cancelDocument` | não implementado hoje; endpoint v2 documentado: `PUT /{type}/{id}/change-state.json` com `canceled` + motivo | `POST /v1/documents/documentCancel/` |
| `createCreditNote` | não implementado hoje; endpoint v2 documentado: `POST /credit_notes.json` com `owner_invoice_id` | `POST /v1/creditNotes/insert/` com `associated_documents` e `related_id` |
| `getDocumentPdf` | não implementado hoje; endpoint v2 documentado: `GET /api/pdf/{document-id}.json` assíncrono (v3: `GET /api/v3/documents/{token}/pdf`) | `POST /v1/documents/getPDFLink/` |
| `sendDocumentByEmail` | não implementado hoje; endpoint v2 documentado: `PUT /{type}/{id}/email-document.json` | **não documentado** |
| `createSupplierInvoice` | fora do objeto central da integração InvoiceXpress atual/não comparável | `POST /v1/supplierInvoices/insert/` |

## 17. Decisões em aberto

1. **Moloni clássico (v1) vs Moloni ON.** Confirmar qual dos produtos usam as
   lojas-alvo antes de desenhar o conector. Esta investigação só cobre a API
   clássica v1 de `moloni.pt/dev`; se as lojas usarem Moloni ON, o conector
   precisa de investigação e desenho próprios sobre a API GraphQL.
2. **Aplicação OAuth única na Cloud vs aplicação por loja.** A opção proposta
   a decidir é uma aplicação OAuth única da OficinaOS, com callback na Cloud
   (`cloud.oficinaos.app`), que conclui a autorização e entrega os tokens à
   instalação da loja. Consequências a assumir explicitamente: a ligação passa
   a depender do Pro/Cloud, os tokens passam pela Cloud e esse fluxo tem de
   entrar na política de privacidade. A alternativa é cada loja registar a sua
   aplicação na área de programadores do Moloni e usar callback local — mais
   fricção de configuração, mas menos dependência da Cloud e menos dados de
   autenticação a circular fora da instalação.

## 18. Verificações ao vivo (dezembro de 2026)

Estas verificações foram feitas contra uma conta real de teste. Não incluem IDs,
tokens, URLs de download nem nomes de contas; servem para fixar comportamentos
que a documentação não deixa claros.

1. **Erros de validação podem vir com HTTP 200.** O corpo traz um array de
   objetos `{code, description}`; o sucesso distingue-se por `valid: 1` e pelo
   identificador criado. Um cliente/documento inválido não pode ser detetado
   apenas pelo status HTTP.
2. **Não há idempotência nativa.** Repetir um `insert` com os mesmos dados cria
   outro documento. A procura pela referência da OficinaOS fica disponível logo
   após a criação e é a mitigação obrigatória antes de qualquer nova tentativa.
3. **Imposto explícito nas linhas.** Cada linha tem de levar imposto explícito
   ou motivo de isenção; não se deve depender de valores por omissão da conta.
4. **Pagamentos na criação.** `CreateInvoiceInput` tem de transportar os
   pagamentos da venda/reparação. A finalização do documento e a liquidação de
   uma fatura simplificada são operações separadas.
5. **`customers/getByVat` é parcial.** A pesquisa por NIF pode devolver
   correspondências parciais; o conector tem de validar igualdade exata antes
   de reutilizar um cliente.
6. **`products/getAll` não desce na árvore.** Com `category_id`, devolve apenas
   os artigos diretos dessa categoria, não os das subcategorias.
7. **Stock pode ficar negativo.** Vender sem stock suficiente não bloqueia a
   operação; reservas e bloqueios têm de existir na OficinaOS.
8. **Vendas entram em `products/getModifiedSince`.** Uma venda que movimenta
   stock marca o artigo como modificado, mesmo sem edição manual da ficha.
9. **Descontos têm bases diferentes.** `financial_discount` é uma percentagem
   global sobre a base tributável; `special_discount` é um valor em euros
   aplicado depois do IVA. Não são intermutáveis.
10. **`status: 1` fecha uma única vez.** Um `update` com `status: 1` fecha o
    documento e movimenta stock uma vez; repetir a chamada não volta a duplicar
    esse movimento, mas também não substitui a reconciliação.
11. **Nota de crédito com `related_id` repõe stock.** Quando ligada ao documento
    original, a devolução de artigos volta ao stock; a ligação é obrigatória
    para evitar divergências de inventário.
12. **PDF em duas etapas.** `getPDFLink` devolve uma página HTML, não o binário
    direto. O PDF binário é obtido no endpoint genérico de downloads com os
    parâmetros opacos `h` e `d` devolvidos nessa página; qualquer URL temporário
    é sensível e nunca pode ir para logs, erros ou persistência local.
13. **OAuth exige callback HTTPS público.** O fluxo rejeita `localhost` e
    `127.0.0.1`; uma instalação LAN não consegue concluir OAuth sem callback
    público ou mediação da Cloud.
14. **Deletes podem falhar em silêncio.** Respostas com `valid: 0` significam
    falha mesmo quando o transporte HTTP foi bem-sucedido; o adaptador tem de
    interpretar sempre o corpo antes de declarar sucesso.

## 19. Leitura final

O Moloni é **mais forte** que o InvoiceXpress no modelo «dono do catálogo e do
stock»: categorias, stock por armazém, documentos de compra e deltas por
`getModifiedSince` existem. É **mais fraco** em três pontos críticos da operação
OficinaOS: não há reserva de stock documentada, não há idempotência nativa de
emissão e não há envio de email documentado. A investigação não encontra blocker
absoluto para uma segunda integração, mas o desenho deve tratar stock/reserva e
emissão idempotente como responsabilidades locais da OficinaOS, com reconciliação
periódica obrigatória.
