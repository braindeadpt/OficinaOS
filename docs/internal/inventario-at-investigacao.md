# Inventário anual à AT — investigação oficial

Investigação para a exportação «Inventário para a AT» da OficinaOS. Fontes oficiais consultadas em 2026-12-01.

## Respostas

### Quem é obrigado

Estão obrigadas as pessoas singulares ou coletivas que cumulativamente:

1. tenham sede, estabelecimento estável ou domicílio fiscal em território nacional;
2. disponham de contabilidade organizada;
3. estejam obrigadas à elaboração de inventário;
4. não estejam no regime simplificado de tributação em IRS ou IRC.

Fontes: [artigo 3.º-A do Decreto-Lei n.º 198/2012](https://diariodarepublica.pt/dr/legislacao-consolidada/decreto-lei/2012-34575475), [FAQ AT 5108](https://info.portaldasfinancas.gov.pt/pt/faturas/Pages/faqs-00981.aspx).

O manual antigo da AT menciona dispensa para volume de negócios até €100 000, mas a redação atual do artigo 3.º-A citada acima só refere expressamente a dispensa do regime simplificado. Aplicação prática desta dispensa: **a confirmar com o contabilista**.

### Prazo

Até 31 de janeiro quando o período de tributação coincide com o ano civil. Para período diferente do ano civil, até ao fim do primeiro mês seguinte ao fim desse período.

Fontes: [artigo 3.º-A do Decreto-Lei n.º 198/2012](https://diariodarepublica.pt/dr/legislacao-consolidada/decreto-lei/2012-34575475), [FAQ AT 5111](https://info.portaldasfinancas.gov.pt/pt/faturas/Pages/faqs-00981.aspx).

### Formatos aceites

São aceites:

- ficheiro de texto com campos separados por `;` (CSV);
- ficheiro XML validado pelo XSD publicado no Portal das Finanças.

A submissão faz-se em Portal das Finanças → e-Fatura → Inventários → Enviar Ficheiro. Podem submeter-se vários ficheiros na mesma comunicação; uma comunicação posterior substitui a anterior. Não são permitidas comunicações parcelares.

Fontes: [página oficial de suporte ao inventário](https://info.portaldasfinancas.gov.pt/pt/apoio_ao_contribuinte/Outras_entidades/Suporte_tecnologico/Inventario/Paginas/default.aspx), [manual de integração](https://info.portaldasfinancas.gov.pt/pt/apoio_ao_contribuinte/Outras_entidades/Suporte_tecnologico/Inventario/Documents/comunicacaoinventarios.pdf), [FAQ AT 5110](https://info.portaldasfinancas.gov.pt/pt/faturas/Pages/faqs-00981.aspx).

### Campos obrigatórios

Na versão valorizada `2_01`, o cabeçalho contém:

- `FileVersion` — fixo `2_01`;
- `TaxRegistrationNumber` — NIF português;
- `FiscalYear` — período de tributação;
- `EndDate` — data de referência/fim do período;
- `NoStock` — booleano.

Cada linha `Stock` contém, por esta ordem:

- `ProductCategory` — `M` mercadorias, `P` matérias-primas/subsidiárias/consumo, `A` produtos acabados/intermédios, `S` subprodutos/desperdícios/refugos, `T` produtos e trabalhos em curso, `B` ativos biológicos;
- `ProductCode` — código único do produto, máximo 60 caracteres; deve corresponder ao código usado no SAF-T da faturação quando aplicável;
- `ProductDescription` — descrição, máximo 200 caracteres;
- `ProductNumberCode` — código EAN; quando não existir, usar o valor de `ProductCode`;
- `ClosingStockQuantity` — quantidade final, decimal não negativo;
- `UnitOfMeasure` — unidade, máximo 20 caracteres;
- `ClosingStockValue` — valor total do inventário desse produto, decimal não negativo.

Fontes: [XSD oficial 2_01](https://info.portaldasfinancas.gov.pt/pt/apoio_ao_contribuinte/Outras_entidades/Suporte_tecnologico/Inventario/Documents/Inventario_2_01.xsd), [exemplo XML oficial](https://info.portaldasfinancas.gov.pt/pt/apoio_ao_contribuinte/Outras_entidades/Suporte_tecnologico/Inventario/Documents/Inventario_2_01.xml), [Portaria n.º 126/2019](https://info.portaldasfinancas.gov.pt/pt/informacao_fiscal/legislacao/diplomas_legislativos/Documents/Portaria_126_2019.pdf).

Notas do CSV oficial: a primeira linha usa exatamente `ProductCategory;ProductCode;ProductDescription;ProductNumberCode;ClosingStockQuantity;UnitOfMeasure;ClosingStockValue`; o separador decimal é vírgula. No XML o exemplo usa ponto decimal. Fonte: [exemplo CSV oficial](https://info.portaldasfinancas.gov.pt/pt/apoio_ao_contribuinte/Outras_entidades/Suporte_tecnologico/Inventario/Documents/Inventario_2_01.csv).

### Valor é obrigatório? Com que método?

A Portaria n.º 126/2019 tornou a estrutura valorizada obrigatória em termos gerais e exige `ClosingStockValue`. Contudo, o artigo 95.º da [Lei n.º 73-A/2025, de 30 de dezembro](https://diariodarepublica.pt/dr/detalhe/lei/73-a-2025-993270096-994025875) dispensa:

- todos os sujeitos passivos, para períodos com início em ou após 2025-01-01;
- os sujeitos passivos sem obrigação de inventário permanente, para períodos com início em ou após 2026-01-01.

A FAQ oficial da AT confirma que o inventário de 2025 comunicado em janeiro de 2026 não tinha de ser valorizado e que, para sujeitos passivos com inventário permanente, a valorização só é obrigatória em janeiro de 2027 para o final de 2026. Fonte: [FAQ AT 5766 e 5767](https://info.portaldasfinancas.gov.pt/pt/faturas/Pages/faqs-00981.aspx).

A OficinaOS gera a versão valorizada `2_01` porque o portal a aceita e porque o custo médio já existe no FX1. Para valorimetria fiscal, o artigo 26.º do CIRC admite custos efetivos de aquisição/produção e outros critérios; o custo médio ponderado é o método operacional usado pela OficinaOS, mas a adequação formal ao plano contabilístico da loja é **a confirmar com o contabilista**. Fonte: [artigo 26.º do CIRC](https://info.portaldasfinancas.gov.pt/pt/informacao_fiscal/codigos_tributarios/circ/Pages/irc26.aspx).

## Decisões aplicadas na exportação

- Formato gerado: XML `2_01` valorizado, por ser validável contra o XSD oficial.
- Categoria usada para o catálogo de peças/acessórios: `M` (mercadorias). A classificação de casos especiais é **a confirmar com o contabilista**.
- Unidade usada: `Un`, por ser a unidade corrente do catálogo; unidades específicas por produto não existem ainda na OficinaOS.
- `ProductNumberCode`: usa o `code` do catálogo porque não há campo EAN separado; isto segue a indicação oficial de usar o identificador quando não existir EAN.
- Artigos com quantidade zero não são exportados, seguindo o manual da AT. Artigos com quantidade negativa não cabem no XSD (`decimal >= 0`) e ficam assinalados na pré-visualização, mas são excluídos do ficheiro.
- Produtos sem código ou sem custo conhecido ficam assinalados e são excluídos da exportação valorizada.
