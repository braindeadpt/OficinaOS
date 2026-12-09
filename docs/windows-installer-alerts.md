# Avisos do Windows no instalador — texto de ajuda PT/EN/ES

Texto curto pronto a adaptar no site. As imagens são ilustrações limpas, sem
dados pessoais, do fluxo SmartScreen em português.

## Português (PT-PT)

### Confirmar que o ficheiro não foi alterado

Na página da release, descarregue também `OficinaOS-Setup.exe.sha256`. Abra o
PowerShell na pasta do download e compare o resultado com a soma publicada:

```powershell
(Get-FileHash .\OficinaOS-Setup.exe -Algorithm SHA256).Hash.ToLower()
```

Só continue se for exatamente igual.

### O Windows mostrou um aviso azul?

Enquanto o instalador não tiver assinatura de código, o Windows pode mostrar
**«O Windows protegeu o computador»**. Isto significa que o ficheiro ainda é
pouco conhecido; não significa, por si só, que tenha encontrado um vírus.

Se descarregou `OficinaOS-Setup.exe` da página oficial de releases do OficinaOS:

1. clique em **«Mais informações»**;
2. confirme que a aplicação é `OficinaOS-Setup.exe` e que o editor aparece como
   desconhecido — é o esperado nesta fase;
3. clique em **«Executar mesmo assim»** e responda **«Sim»** ao pedido de
   administrador.

![SmartScreen — Mais informações](screenshots/windows/smartscreen-mais-informacoes.png)

![SmartScreen — Executar mesmo assim](screenshots/windows/smartscreen-executar-mesmo-assim.png)

Se o nome do ficheiro ou a origem não forem estes, cancele e descarregue outra
vez a partir da release oficial. Não desative o SmartScreen nem o Defender.

### Os outros dispositivos não chegam à app?

A firewall do Windows só deixa entrar ligações ao OficinaOS em redes marcadas
como **«Privada»** ou **«Domínio»**. Se a rede da loja estiver marcada como
**«Pública»**, o próprio PC continua a abrir a app, mas tablets, telemóveis e
outros computadores não conseguem ligar-se.

No PC onde o OficinaOS está instalado:

1. abra **Definições → Rede e Internet**;
2. escolha **Wi-Fi** (ou **Ethernet**, se usar cabo) e abra a rede ligada;
3. em **Tipo de perfil de rede**, selecione **Privada**.

Faça isto apenas na rede da loja, que controla e em que confia. Não é preciso
reinstalar o OficinaOS; a alteração é imediata.

### Instalar com winget

Depois de o pacote ser aceite no catálogo público, a alternativa é:

```powershell
winget install --id OficinaOS.OficinaOS --exact
```

O winget descarrega o instalador a partir da release oficial e executa-o com os
parâmetros silenciosos do Inno Setup; o pedido de administrador continua a ser
necessário. Se o pacote ainda não aparecer, use o instalador `.exe` — a
submissão pode estar em revisão.

## English

### Verify the file hash

Download `OficinaOS-Setup.exe.sha256` from the same release. In PowerShell, in
the download folder, compare the output with the published checksum:

```powershell
(Get-FileHash .\OficinaOS-Setup.exe -Algorithm SHA256).Hash.ToLower()
```

Continue only if it matches exactly.

### Windows showed a blue warning?

While the installer is unsigned, Windows may show **“Windows protected your
PC”**. This means the file is still little-known; it does not by itself mean
malware was found.

If you downloaded `OficinaOS-Setup.exe` from the official OficinaOS releases
page:

1. click **“More info”**;
2. check that the app is `OficinaOS-Setup.exe` and the publisher is unknown —
   this is expected for now;
3. click **“Run anyway”** and answer **“Yes”** to the administrator prompt.

If the file name or source is different, cancel and download it again from the
official release. Do not disable SmartScreen or Defender.

### Other devices cannot reach the app?

The Windows firewall only allows inbound connections to OficinaOS on networks
marked as **Private** or **Domain**. If the shop network is marked as
**Public**, the PC itself can still open the app, but tablets, phones and other
computers cannot connect to it.

On the PC where OficinaOS is installed:

1. open **Settings → Network & internet**;
2. choose **Wi-Fi** (or **Ethernet**, if wired) and open the connected network;
3. under **Network profile type**, select **Private**.

Do this only on the shop network that you control and trust. You do not need
to reinstall OficinaOS; the change takes effect immediately.

### Install with winget

Once the package is accepted in the public catalog, the alternative is:

```powershell
winget install --id OficinaOS.OficinaOS --exact
```

Winget downloads the installer from the official release and runs it with the
Inno Setup silent switches; administrator approval is still required. If the
package is not available yet, use the `.exe` installer — the submission may be
under review.

## Español

### Comprobar que el archivo no fue modificado

Descargue también `OficinaOS-Setup.exe.sha256` desde la misma release. En
PowerShell, en la carpeta de descargas, compare el resultado con la suma
publicada:

```powershell
(Get-FileHash .\OficinaOS-Setup.exe -Algorithm SHA256).Hash.ToLower()
```

Continúe solo si coincide exactamente.

### ¿Windows mostró un aviso azul?

Mientras el instalador no tenga firma de código, Windows puede mostrar
**«Windows protegió su PC»**. Significa que el archivo todavía es poco
conocido; no significa por sí solo que se haya encontrado malware.

Si descargó `OficinaOS-Setup.exe` desde la página oficial de releases de
OficinaOS:

1. pulse **«Más información»**;
2. compruebe que la aplicación es `OficinaOS-Setup.exe` y que el editor aparece
   como desconocido — es lo esperado por ahora;
3. pulse **«Ejecutar de todos modos»** y responda **«Sí»** al aviso de
   administrador.

Si el nombre del archivo o el origen no coinciden, cancele y descárguelo otra
vez desde la release oficial. No desactive SmartScreen ni Defender.

### ¿Otros dispositivos no llegan a la aplicación?

El firewall de Windows solo permite conexiones entrantes a OficinaOS en redes
marcadas como **Privada** o **Dominio**. Si la red de la tienda está marcada
como **Pública**, el propio PC puede seguir abriendo la aplicación, pero las
tabletas, los teléfonos y otros ordenadores no consiguen conectarse.

En el PC donde está instalado OficinaOS:

1. abra **Configuración → Red e Internet**;
2. elija **Wi-Fi** (o **Ethernet**, si usa cable) y abra la red conectada;
3. en **Tipo de perfil de red**, seleccione **Privada**.

Haga esto solo en la red de la tienda que controla y en la que confía. No es
necesario reinstalar OficinaOS; el cambio surte efecto inmediatamente.

### Instalar con winget

Cuando el paquete sea aceptado en el catálogo público, la alternativa es:

```powershell
winget install --id OficinaOS.OficinaOS --exact
```

Winget descarga el instalador desde la release oficial y lo ejecuta con los
parámetros silenciosos de Inno Setup; la aprobación de administrador sigue
siendo necesaria. Si el paquete aún no aparece, use el instalador `.exe` — el
envío puede estar en revisión.
