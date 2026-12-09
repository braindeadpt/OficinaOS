# HTTPS na rede local

O OficinaOS passa a poder servir a interface em **HTTPS dentro da loja**, ao lado do HTTP normal. Isto elimina os avisos de transferência dos browsers e desbloqueia funcionalidades que exigem um contexto seguro (câmara, notificações, PWA, clipboard, File System Access), sem afastar a loja da rede local.

## Princípio fundamental

- O **HTTP continua sempre disponível na porta 4000** como reserva.
- O **HTTPS corre ao lado, por omissão na porta 4443**, mas o listener só abre quando existe um certificado válido/configurado para servir.
- A app **nunca força redirect** de HTTP para HTTPS.
- Se o certificado faltar, estiver expirado ou o DNS falhar, a loja continua a trabalhar pelo HTTP.
- Nenhum cliente precisa de instalar certificados nem configurar a app manualmente no modo Pro.

## Modo Pro — certificado automático

Com o módulo Pro `lan-https` ativo:

1. A Cloud atribui à loja um nome aleatório estável, por exemplo:
   `abc123xy.lan.oficinaos.app`
2. Esse nome aponta para o IPv4 privado do servidor da loja (`192.168.x.x`, `10.x.x.x` ou `172.16-31.x.x`).
3. A app gera a chave privada **localmente** e envia apenas um CSR à Cloud.
4. A Cloud valida o pedido por ACME DNS-01 e devolve um certificado público do Let's Encrypt.
5. A app carrega o certificado sem reiniciar e renova-o a partir de 30 dias antes de expirar, com novas tentativas diárias em caso de falha.
6. Se o IPv4 da rede mudar, a app atualiza o registo DNS.

O identificador é aleatório e não contém o nome da loja porque os certificados públicos aparecem em registos de Certificate Transparency.

### O que passa pela Cloud

Os dados operacionais da loja **não passam pela Cloud**. Para este módulo, a Cloud só recebe:

- o IPv4 privado a publicar no DNS;
- o CSR (pedido de certificado, que contém a chave pública e o nome DNS);
- material público do certificado devolvido pelo ACME.

A chave privada do certificado **nunca sai do servidor da loja**, não entra na base de dados, não é devolvida pela API e não é escrita em logs.

### Onde ficam os ficheiros

Os ficheiros ficam em:

```text
<instalação>/lan-https/
```

com permissões `0600` para a chave. É um diretório privado ao lado de `UPLOAD_DIR` (por exemplo, `/app/lan-https` em Docker), nunca dentro da árvore servida de uploads nem dos backups/exportações. Em Docker fica no volume persistente `lan-https-data`; em instalações empacotadas fica na árvore `data` preservada pelas atualizações. `LAN_HTTPS_DIR` pode definir outro diretório privado.

## Modo gratuito — trazer o certificado da loja

Sem o módulo `lan-https`, a loja pode instalar o seu próprio par certificado/chave em:

**Definições → OficinaOS Cloud → HTTPS na rede local**

A app valida que:

- o certificado e a chave são PEM válidos;
- a chave corresponde ao certificado;
- o certificado está dentro do prazo;
- o nome DNS indicado é coberto pelo certificado;
- o nome não é wildcard.

Não há renovação automática neste modo. A app avisa quando faltarem menos de 30 dias para expirar. Se o modo Pro for ativado, o certificado manual existente continua a servir até o primeiro certificado ACME ficar pronto; a comutação só acontece quando há material Cloud completo no disco.

> Importante: antes de existir HTTPS, a primeira instalação manual pode passar por HTTP local não cifrado. Cola a chave a partir do próprio servidor ou de um dispositivo confiável dentro da rede da loja; nunca a envies por email, chat ou pela internet. Quando já existe um certificado manual ativo, a substituição tem de ser feita pelo endereço HTTPS; o HTTP só volta a ser aceite para esta operação se esse certificado deixar de estar a ser servido (expirado, inválido ou removido). Depois de guardada, a chave fica só no disco local e não volta a ser mostrada pela API.

> Importante: um certificado manual só elimina avisos se os clientes confiarem nele. Um certificado autoassinado continua a exigir exceção ou instalação da raiz nos dispositivos. Para uso real sem configuração dos clientes, o modo Pro é o caminho suportado.

## DNS rebinding nos routers

O nome `*.lan.oficinaos.app` é público mas resolve para um endereço privado. Alguns routers, DNSmasq, Pi-hole, firewalls ou operadoras interpretam isto como possível **DNS rebinding** e recusam a resposta.

A app verifica periodicamente se o nome resolve para o IP esperado dentro da rede da loja. Quando falha, as definições mostram o estado e a alternativa HTTP.

Correções habituais:

- permitir `lan.oficinaos.app` na proteção contra DNS rebinding do router;
- adicionar uma exceção/reescrita para o nome exato da loja;
- no Pi-hole/DNSmasq, permitir respostas RFC1918 para esse domínio;
- nalguns routers de operadora sem opção, usar outro servidor DNS local ou manter HTTP.

Exemplo de fallback mostrado pela app:

```text
http://192.168.1.20:4000
```

## Docker e IP anunciado

Os ficheiros Compose base publicam apenas:

```text
4000:4000  HTTP permanente
```

Não publicam `0` nem uma porta HTTPS aleatória. Em Docker o HTTPS LAN fica desligado por omissão (`LAN_HTTPS_PUBLIC_PORT=0` dentro do contentor), mesmo que já exista certificado no volume. Depois de configurar/emitir o certificado, a publicação é um opt-in explícito com porta fixa:

```bash
# build local
docker compose -f docker-compose.yml -f docker-compose.lan-https.yml up -d

# imagem GHCR da instalação normal
docker compose -f docker-compose.app.yml -f docker-compose.lan-https.yml up -d
```

O overlay publica `4443:4443` e define `HTTPS_PORT=4443` + `LAN_HTTPS_PUBLIC_PORT=4443` de forma coerente. Para outra porta, copia o overlay e ajusta as três ocorrências de `4443` para uma porta livre; não uses `0` num mapping Docker, porque o Docker interpretaria esse valor como porta aleatória. Se a porta escolhida estiver ocupada, o Docker falha antes do contentor arrancar — não existe fallback automático possível dentro da app, por isso a porta tem de ser escolhida antes do `up`. O mapping Docker é estático depois do `up`, mas a app só abre o listener TLS enquanto houver certificado válido/configurado; se o certificado for removido/expirar ou `LAN_HTTPS_PUBLIC_PORT=0`, o servidor fecha esse listener e a porta publicada fica sem serviço.

Fora de Docker, `LAN_HTTPS_PUBLIC_PORT=0` é igualmente uma contingência HTTP-only: não só esconde o URL como impede o bind TLS, mesmo existindo material de certificado válido em disco.

### Firewall e chave em Windows

No instalador de serviço, a regra permanente de firewall abre apenas o HTTP (`4000`). A regra `OficinaOS HTTPS LAN` é criada pela app apenas enquanto existe certificado válido carregado, fica limitada ao `bun.exe` bundled que abre o socket e aos perfis **Privado/Domínio** — nunca Público — e é removida quando o certificado sai/expira, quando `LAN_HTTPS_PUBLIC_PORT=0` ou ao desinstalar. O HTTP permanece disponível como reserva.

No caminho portátil, antes de escrever qualquer chave a app fecha a ACL NTFS de `data\lan-https`: sem herança alargada e sem `Users`, com acesso apenas ao utilizador que corre a app, SYSTEM, NETWORK SERVICE e Administrators. Uma falha de ACL impede a escrita da chave em vez de a deixar sem proteção.

A app tenta descobrir o IPv4 nesta ordem:

1. `LAN_HTTPS_ADVERTISE_IP`;
2. um IPv4 privado em `APP_URL`/`API_URL`;
3. os adaptadores locais.

Em Docker com bridge networking, o adaptador do contentor pode ser uma rede interna Docker. Nesse caso configurar explicitamente:

```env
LAN_HTTPS_ADVERTISE_IP=192.168.1.20
```

e recria o contentor para aplicar a variável (`docker compose restart` não relê `.env`):

```bash
# build local com HTTPS ativado
docker compose -f docker-compose.yml -f docker-compose.lan-https.yml up -d --force-recreate app

# imagem GHCR com HTTPS ativado
docker compose -f docker-compose.app.yml -f docker-compose.lan-https.yml up -d --force-recreate app
```

Se a instalação ainda estiver no modo base HTTP-only, usa o mesmo comando sem `-f docker-compose.lan-https.yml`.

## Segurança em HTTPS

Quando um pedido entra pelo listener HTTPS:

- `upgrade-insecure-requests` é ativado para essa resposta. HSTS não é usado no hostname LAN porque o HTTP permanente é uma reserva explícita no mesmo nome;
- cookies emitidos nessa resposta são reforçados com `Secure` e `SameSite=None`;
- o hostname exato da loja é aceite para autenticação e WebSocket same-origin.

A confiança de autenticação é separada por origem de certificado: o nome Cloud `<id>.lan.oficinaos.app` só é confiável com o módulo Pro sincronizado/fresco; o nome manual só quando os metadados ativos já voltaram ao par manual. Se o Pro for revogado, um certificado manual guardado não mantém o nome Cloud antigo autorizado. Não é usado wildcard de origem para todo o `lan.oficinaos.app`.

## Piloto — o que verificar na loja do dono

Antes de alargar a 2 ou 3 lojas:

1. **Ativação**
   - conceder `lan-https` à loja na Cloud;
   - sincronizar os módulos na app;
   - em Docker, depois da primeira emissão/configuração, recriar com `docker-compose.lan-https.yml`;
   - confirmar que aparece o endereço `https://<id>.lan.oficinaos.app:4443`.

2. **Certificado**
   - estado «HTTPS ativo»;
   - validade correta;
   - data de renovação cerca de 30 dias antes do fim;
   - certificado carregado sem reiniciar a app.

3. **Browser**
   - abrir o endereço HTTPS num PC Windows;
   - confirmar cadeado sem aviso;
   - transferir um ficheiro e confirmar que não aparece aviso de transferência insegura;
   - confirmar login, sessão, impressão e WebSocket/tempo real.

4. **Telemóvel/Android**
   - abrir o mesmo endereço no browser do telemóvel;
   - testar a app Capacitor se aplicável;
   - confirmar câmara/clipboard/notificações quando usadas.

5. **DNS/router**
   - testar no router da loja do dono;
   - testar depois em 2 ou 3 routers de operadoras diferentes;
   - registar modelo do router, operadora, firmware e mensagem exata quando houver bloqueio;
   - confirmar que as instruções de DNS rebinding aparecem e que o HTTP continua utilizável.

6. **Mudança de IP**
   - mudar o servidor para outro IPv4 privado;
   - confirmar que a Cloud atualiza o registo A;
   - confirmar que o nome volta a resolver para o novo IP.

7. **Renovação e falhas**
   - simular Cloud offline: o certificado atual deve continuar válido e o HTTP disponível;
   - simular emissão falhada: deve haver erro visível sem expor chave;
   - confirmar nova tentativa no dia seguinte ou com «Verificar / renovar agora».

8. **Revogação**
   - remover o módulo na Cloud;
   - sincronizar;
   - confirmar que o registo DNS é removido na Cloud e que a app volta ao modo gratuito/HTTP;
   - se existir certificado manual guardado, confirmar que volta a ser usado.

9. **Privacidade da chave**
   - confirmar que a chave existe apenas no volume/pasta local;
   - confirmar permissões `0600`;
   - confirmar que o status/API nunca devolve blocos `PRIVATE KEY`;
   - confirmar que backups/exportações não incluem a chave.

## Limitações conhecidas desta fase

- Não há servidor DNS dentro da app nem nada a escutar na porta 53.
- Routers sem forma de desativar DNS rebinding podem impedir o modo HTTPS; o fallback HTTP permanece.
- A emissão e a renovação precisam de internet no momento da emissão; a operação HTTPS local usa depois o certificado já instalado até ele expirar.
- O piloto e a criação dos segredos reais da Cloud/ACME são passos operacionais posteriores do dono.
