# -*- coding: utf-8 -*-
"""Normaliza pt.json para Português Europeu (pt-PT).
Aplica correções sistemáticas de pt-BR → pt-PT + overrides por key."""
import json, re, io, sys

PATH = "src/i18n/locales/pt.json"
d = json.load(open(PATH, encoding="utf-8"))

# ── 1. Substituições ordenadas (frase primeiro, palavra depois) ──────────
SUBS = [
    # gender agreement antes do swap reparo→reparação
    ("o seu reparo", "a sua reparação"), ("O seu reparo", "A sua reparação"),
    ("este reparo", "esta reparação"), ("Este reparo", "Esta reparação"),
    ("do reparo", "da reparação"), ("Do reparo", "Da reparação"),
    ("no reparo", "na reparação"), ("num reparo", "numa reparação"),
    ("um reparo", "uma reparação"), ("Um reparo", "Uma reparação"),
    ("nenhum reparo", "nenhuma reparação"), ("Nenhum reparo", "Nenhuma reparação"),
    ("o reparo", "a reparação"), ("O reparo", "A reparação"),
    ("reparo ativo", "reparação ativa"), ("reparo listado", "reparação listada"),
    ("reparo encontrado", "reparação encontrada"), ("reparo adicionado", "reparação adicionada"),
    ("reparo criado", "reparação criada"), ("reparo concluído", "reparação concluída"),
    ("reparo suspenso", "reparação suspensa"),
    ("reparos", "reparações"), ("Reparos", "Reparações"),
    ("reparo", "reparação"), ("Reparo", "Reparação"),

    # parte → peça (componente)
    ("partes", "peças"), ("Partes", "Peças"),
    ("parte", "peça"), ("Parte", "Peça"),

    # gerúndio BR → "a" + infinitivo PT-PT
    ("Analisando", "A analisar"), ("analisando", "a analisar"),
    ("Inspecionando", "A inspecionar"), ("Consultando", "A consultar"),
    ("Salvando", "A guardar"), ("salvando", "a guardar"),
    ("Testando", "A testar"), ("testando", "a testar"),
    ("Mudando", "A alterar"), ("mudando", "a alterar"),
    ("Enviando", "A enviar"), ("enviando", "a enviar"),
    ("Criando", "A criar"), ("criando", "a criar"),
    ("Aguardando", "A aguardar"), ("aguardando", "a aguardar"),
    ("Esperando", "A aguardar"), ("esperando", "a aguardar"),
    ("Carregando", "A carregar"), ("carregando", "a carregar"),
    ("Adicionando", "A adicionar"), ("adicionando", "a adicionar"),
    ("Mostrando", "A mostrar"), ("mostrando", "a mostrar"),
    ("retornando", "de regresso"),
    ("Atualizando", "A atualizar"), ("atualizando", "a atualizar"),
    ("Processando", "A processar"), ("Removendo", "A remover"),
    ("Verificando", "A verificar"), ("Conectando", "A ligar"),
    ("Iniciando", "A iniciar"), ("Finalizando", "A finalizar"),
    ("Imprimindo", "A imprimir"), ("Exportando", "A exportar"),
    ("Sincronizando", "A sincronizar"), ("Aplicando", "A aplicar"),
    ("Confirmando", "A confirmar"), ("Cancelando", "A cancelar"),
    ("Editando", "A editar"), ("Abandonando", "A abandonar"),
    ("Buscando", "A procurar"), ("Pesquisando", "A pesquisar"),

    # NOTE: senha → palavra-passe é aplicado via regex \b em fix() abaixo
    # (replace simples corrompia "desenhada" → "depalavra-passeda")

    # e-mail → email (AO90)
    ("e-mail", "email"), ("E-mail", "Email"),

    # usuário → utilizador
    ("usuários", "utilizadores"), ("Usuários", "Utilizadores"),
    ("usuário", "utilizador"), ("Usuário", "Utilizador"),

    # estoque → stock
    ("estoque", "stock"), ("Estoque", "Stock"),

    # configurações → definições (não mexe em Configuração/Configurar)
    ("Configurações", "Definições"), ("configurações", "definições"),

    # login → sessão
    ("fazer login", "iniciar sessão"), ("Fazer login", "Iniciar sessão"),
    ("Fazendo login", "A iniciar sessão"), ("fazendo login", "a iniciar sessão"),
    ("Faça login", "Inicie sessão"), ("faça login", "inicie sessão"),
    ("falha no login", "falha no início de sessão"),
    ("tentativas de login", "tentativas de início de sessão"),
    ("Hora de login", "Hora de início de sessão"),
    ("página de login", "página de início de sessão"),
    ("próximo login", "próximo início de sessão"),

    # conectado → ligado
    ("Conectado", "Ligado"), ("conectado", "ligado"),
    ("Desconectado", "Desligado"), ("desconectado", "desligado"),
    ("Conexão", "Ligação"), ("conexão", "ligação"),
    ("conectividade", "conetividade"), ("Conectividade", "Conetividade"),

    # excluir/deletar/apagar → eliminar
    ("Excluir", "Eliminar"), ("excluir", "eliminar"),
    ("excluídos", "eliminados"), ("excluídas", "eliminadas"),
    ("excluído", "eliminado"), ("excluído", "eliminado"), ("excluída", "eliminada"),
    ("Deletar", "Eliminar"), ("deletar", "eliminar"),
    ("deletado", "eliminado"), ("deletada", "eliminada"),

    # misc vocab
    ("Câmera", "Câmara"), ("câmera", "câmara"),
    ("em andamento", "em curso"),
    ("não rastreado", "não registado"), ("não rastreada", "não registada"),
    ("Ingestão Rápida", "Registo rápido"),
    ("Ingestão", "Receção"), ("ingestão", "receção"),
    ("Placa de estado de reparação", "Quadro de estado das reparações"),
    ("placa de reparação", "quadro de reparações"),
    ("tente mais tarde", "tente novamente mais tarde"),
    ("Solicite um novo", "Peça um novo"),
    ("O email válido é obrigatório", "É obrigatório um email válido"),
]

# ── 2. Overrides exatos por key ──────────────────────────────────────────
OVERRIDES = {
    # Texto RGPD do REGISTOS — o gerúndio é intencional neste texto legal
    # (restauro pedido pelo dono); sem o pin o SUB global voltava a
    # escrever «a enviar».
    "ponto.info_doc_rights_5": "Pode pedir os seus registos a qualquer momento enviando REGISTOS (ou REGISTOS MM/AAAA para um mês anterior) pelo mesmo canal que usa para picar o ponto: recebe um resumo do mês e um link de uso único, válido por 24 horas, para o PDF.",
    "front_desk.quick_intake": "Registo rápido",
    "front_desk.no_active_repairs": "Sem reparações ativas no momento",
    "tech_dashboard.my_repair_board": "O meu quadro de reparações",
    "tech_dashboard.kanban_intake": "Receção",
    "status.INTAKE": "Receção",
    "jobStatus.INTAKE": "Receção",
    "returns_photos_intake": "Receção (prova do problema)",
    "returns_file_button": "Registar pedido de devolução",
    "reset_password_desc": "Defina uma nova palavra-passe para {{name}}. Terá de a alterar no próximo início de sessão.",
    "add_user_modal_error_email": "É obrigatório um email válido",
    "tracking_on_hold_desc": "A sua reparação está temporariamente suspensa. Isto pode acontecer quando estamos a aguardar informações ou confirmação. Retomaremos o mais breve possível.",
    "ai_agent_tool_get_schema": "A inspecionar o esquema",
    "ai_agent_tool_query_database": "A consultar a base de dados",
    "profile_activity_user_sign_in": "Sessão iniciada",
    "profile_activity_user_sign_out": "Sessão terminada",

    # Google Translate traduz "tablet" para "Comprimido" (o medicamento) —
    # em pt-PT o equipamento é "tablet" mesmo.
    "device_category.tablet": "Tablet",

    # ── orçamento (não "cotação"/"citação") — quote de reparação ────────
    # NOTA: "cotação" só é errada nestas keys; em contexto de bolsa/câmbio
    # é o termo correto, por isso overrides por key em vez de SUB global.
    "errors.quote_not_found": "Orçamento não encontrado",
    "errors.quote_already_responded": "Este orçamento já foi respondido",
    "errors.quote_superseded": "Este orçamento já não é atual — foi enviada uma versão mais recente",
    "errors.send_quote": "Falha ao enviar o orçamento",
    "errors.fetch_quotes": "Falha ao carregar os orçamentos",
    "quotes.section_title": "Orçamentos",
    "quotes.send": "Enviar orçamento",
    "quotes.send_title": "Enviar orçamento ao cliente",
    "quotes.send_hint": "O cliente irá rever este orçamento na página de acompanhamento e poderá aprová-lo ou recusá-lo.",
    "quotes.send_submit": "Enviar orçamento",
    "quotes.sent_success": "Orçamento enviado ao cliente",
    "quotes.amount": "Valor",
    "quotes.note_hint": "Opcional — apresentado ao lado do orçamento na página de acompanhamento",
    "quotes.empty": "Ainda não foram enviados orçamentos",
    "quotes.responded_at": "Respondido {{time}}",
    "jobs_history_action_QUOTE_SENT": "Orçamento enviado",
    "jobs_history_action_QUOTE_RESPONDED": "Resposta ao orçamento",
    "tracking_quote_approve": "Aprovar orçamento",
    "tracking_quote_approved": "Aprovou este orçamento",
    "tracking_quote_rejected": "Recusou este orçamento",
    "tracking_quote_responded_at": "Respondido {{time}}",
    "tracking_quote_awaiting": "Este orçamento aguarda a sua resposta. Continue a acompanhar a reparação com os últimos 4 dígitos do seu telefone.",

    # "track" neste contexto é "acompanhar" — "pista"/"rastreamento" são BR
    "jobs_detail_track": "Acompanhar",
    "tracking_track_btn": "Acompanhar",

    # ── recibo digital + garantia na página de acompanhamento ───────────
    # alinhado com o recibo impresso ("Por pagar"/"Pago (sinal)")
    "tracking_receipt_balance": "Por pagar",
    "tracking_receipt_deposit": "Sinal",
    "tracking_warranty_expired": "expirada",
    "tracking_warranty_until": "válida até {{date}}",
}

# regex: "{{var}}m atrás" → "há {{var}}m"  (ordem PT-PT)
RE_ATRAS = re.compile(r"(\{\{\w+\}\})(\w+) atrás")

changed = []
RE_SENHA = [
    (re.compile(r"\bsenhas\b"), "palavras-passe"),
    (re.compile(r"\bSenhas\b"), "Palavras-passe"),
    (re.compile(r"\bsenha\b"), "palavra-passe"),
    (re.compile(r"\bSenha\b"), "Palavra-passe"),
]
def fix(v):
    if not isinstance(v, str):
        return v
    nv = RE_ATRAS.sub(r"há \1\2", v)
    for old, new in SUBS:
        if old in nv:
            nv = nv.replace(old, new)
    for rx, new in RE_SENHA:
        nv = rx.sub(new, nv)
    return nv

def walk(o, path=""):
    for k in o:
        p = f"{path}.{k}" if path else k
        if isinstance(o[k], dict):
            walk(o[k], p)
        elif isinstance(o[k], str):
            if p in OVERRIDES:
                if o[k] != OVERRIDES[p]:
                    changed.append(p); o[k] = OVERRIDES[p]
            else:
                nv = fix(o[k])
                if nv != o[k]:
                    changed.append(p); o[k] = nv
walk(d)

json.dump(d, open(PATH, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
open(PATH, "a", encoding="utf-8").write("\n")
print(f"{len(changed)} keys alteradas")

# verificação: sobras de padrões BR
text = json.dumps(d, ensure_ascii=False)
left = {}
for name, pat in {
    "gerúndio": r"\b[A-ZÀ-Ü]?[a-zà-ü]+(?:ando|endo|indo)\b",
    "senha": r"\b[Ss]enha\b", "usuário": r"[Uu]suário", "estoque": r"[Ee]stoque",
    "e-mail": r"e-mail", "login": r"\blogin\b", "Ingestão": r"[Ii]ngest",
    "reparo": r"\breparo\b", "parte": r"\bparte\b", "exclu/delet": r"[Ee]xclu|[Dd]elet",
    "Conectado": r"[Cc]onectado", "Configurações": r"[Cc]onfigurações",
    "atrás": r"atrás", "andamento": r"andamento", "você": r"você",
    "celular": r"[Cc]elular", "tela": r"\b[Tt]ela\b", "arquivo": r"[Aa]rquivo",
}.items():
    n = len(re.findall(pat, text))
    if n: left[name] = n
print("Sobras:", left if left else "nenhuma")
