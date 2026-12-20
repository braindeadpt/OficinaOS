export interface ErrorInfo {
  message: string;
  status: number;
}

export const ERRORS = {
  // ── Auth ───────────────────────────────────────────────────────────────
  UNAUTHORIZED: { status: 401, message: "errors.unauthorized" },
  FORBIDDEN: { status: 403, message: "errors.forbidden" },
  CUSTOMER_PERSONAL_FIELDS_FORBIDDEN: {
    status: 403,
    message: "errors.customer_personal_fields_forbidden",
  },
  ACCOUNT_DISABLED: { status: 403, message: "errors.account_disabled" },
  ACCOUNT_LOCKED: { status: 423, message: "errors.account_locked" },
  FORBIDDEN_STATUS_TRANSITION: {
    status: 403,
    message: "errors.forbidden_status_transition",
  },
  CANCEL_WINDOW_EXPIRED: {
    status: 403,
    message: "errors.cancel_window_expired",
  },
  CANCEL_NOT_CREATOR: { status: 403, message: "errors.cancel_not_creator" },
  CANNOT_DEACTIVATE_OWN: {
    status: 400,
    message: "errors.cannot_deactivate_own",
  },
  AVATAR_NOT_OWN: { status: 403, message: "errors.avatar_not_own" },
  CURRENT_PASSWORD_INCORRECT: {
    status: 400,
    message: "errors.current_password_incorrect",
  },
  PASSWORD_SAME_AS_OLD: { status: 400, message: "errors.password_same_as_old" },
  NO_PASSWORD_SET: { status: 400, message: "errors.no_password_set" },
  SETUP_ALREADY_DONE: { status: 409, message: "errors.setup_already_done" },
  SETUP_NOT_LOCAL: { status: 403, message: "errors.setup_not_local" },
  CANNOT_END_CURRENT_SESSION: {
    status: 400,
    message: "errors.cannot_end_current_session",
  },

  // ── Validation ─────────────────────────────────────────────────────────
  VALIDATION_ERROR: { status: 400, message: "errors.validation_error" },
  INVALID_CUSTOMER_ID: { status: 400, message: "errors.invalid_customer_id" },
  AT_LEAST_ONE_FIELD: { status: 400, message: "errors.at_least_one_field" },
  QUOTE_AMOUNT_REQUIRED: {
    status: 400,
    message: "errors.quote_amount_required",
  },
  NO_FILE_UPLOADED: { status: 400, message: "errors.no_file_uploaded" },
  INVALID_FILE_TYPE: { status: 400, message: "errors.invalid_file_type" },
  INVALID_FILE_CONTENT: {
    status: 400,
    message: "errors.invalid_file_content",
  },
  FILE_TOO_LARGE: { status: 413, message: "errors.file_too_large" },
  MISSING_LOOKUP_PARAMS: {
    status: 400,
    message: "errors.missing_lookup_params",
  },
  INVALID_JOB_CODE: { status: 400, message: "errors.invalid_job_code" },
  INVALID_PHONE4: { status: 400, message: "errors.invalid_phone4" },
  INVALID_CURSOR: { status: 400, message: "errors.invalid_cursor" },
  IS_ACTIVE_BOOLEAN: { status: 400, message: "errors.is_active_boolean" },

  // ── Not Found ──────────────────────────────────────────────────────────
  NOT_FOUND: { status: 404, message: "errors.not_found" },
  JOB_NOT_FOUND: { status: 404, message: "errors.job_not_found" },
  CUSTOMER_NOT_FOUND: { status: 404, message: "errors.customer_not_found" },
  PART_NOT_FOUND: { status: 404, message: "errors.part_not_found" },
  REPAIR_NOT_FOUND: { status: 404, message: "errors.repair_not_found" },
  USER_NOT_FOUND: { status: 404, message: "errors.user_not_found" },
  TEMPLATE_NOT_FOUND: { status: 404, message: "errors.template_not_found" },
  SESSION_NOT_FOUND: { status: 404, message: "errors.session_not_found" },
  RESOURCE_NOT_FOUND: { status: 404, message: "errors.resource_not_found" },
  BRAND_NOT_FOUND: { status: 404, message: "errors.brand_not_found" },
  CONVERSATION_NOT_FOUND: {
    status: 404,
    message: "errors.conversation_not_found",
  },
  MESSAGE_NOT_FOUND: { status: 404, message: "errors.message_not_found" },
  INSTRUCTION_NOT_FOUND: {
    status: 404,
    message: "errors.instruction_not_found",
  },
  MEMORY_NOT_FOUND: { status: 404, message: "errors.memory_not_found" },
  AGENT_DEFINITION_NOT_FOUND: {
    status: 404,
    message: "errors.agent_definition_not_found",
  },

  // ── Conflict ───────────────────────────────────────────────────────────
  CONFLICT: { status: 409, message: "errors.conflict" },
  IMPORT_PREVIEW_STALE: {
    status: 409,
    message: "errors.import_preview_stale",
  },
  MERGE_PREVIEW_STALE: {
    status: 409,
    message: "errors.merge_preview_stale",
  },
  IMPORT_WRITE_FAILED: {
    status: 409,
    message: "errors.import_write_failed",
  },
  IMPORT_UNDO_NEWER_FIRST: {
    status: 409,
    message: "errors.import_undo_newer_first",
  },
  IMPORT_UNDO_EXPIRED: {
    status: 409,
    message: "errors.import_undo_expired",
  },
  DUPLICATE_BRAND: { status: 409, message: "errors.duplicate_brand" },
  DUPLICATE_CUSTOMER_PHONE: {
    status: 409,
    message: "errors.duplicate_customer_phone",
  },
  DUPLICATE_MODEL: { status: 409, message: "errors.duplicate_model" },
  DUPLICATE_REPAIR: { status: 409, message: "errors.duplicate_repair" },
  PART_IN_USE: { status: 409, message: "errors.part_in_use" },
  REPAIR_IN_USE: { status: 409, message: "errors.repair_in_use" },
  JOB_IN_TERMINAL_STATUS: {
    status: 409,
    message: "errors.job_in_terminal_status",
  },
  CONFLICT_STATUS_TRANSITION: {
    status: 409,
    message: "errors.conflict_status_transition",
  },
  INVALID_TRANSITION: { status: 409, message: "errors.invalid_transition" },
  PHOTO_LIMIT_REACHED: { status: 409, message: "errors.photo_limit_reached" },
  USERNAME_EXISTS: { status: 409, message: "errors.username_exists" },
  EMAIL_EXISTS: { status: 409, message: "errors.email_exists" },

  // ── Business Logic ─────────────────────────────────────────────────────
  INVALID_CUSTOMER: { status: 400, message: "errors.invalid_customer" },
  INSUFFICIENT_STOCK: { status: 409, message: "errors.insufficient_stock" },
  STOCK_CHANGED: { status: 409, message: "errors.stock_changed" },
  INVALID_PAYMENT_AMOUNT: {
    status: 400,
    message: "errors.invalid_payment_amount",
  },
  PAYMENT_EXCEEDS_BALANCE: {
    status: 409,
    message: "errors.payment_exceeds_balance",
  },
  PAYMENT_NOT_FOUND: { status: 404, message: "errors.payment_not_found" },
  PAYMENT_ON_DELIVERY_ALREADY_MARKED: {
    status: 409,
    message: "errors.pod_already_marked",
  },
  PAYMENT_ON_DELIVERY_NOT_MARKED: {
    status: 409,
    message: "errors.pod_not_marked",
  },
  NO_PAYMENT_DUE: { status: 409, message: "errors.no_payment_due" },
  SALE_NOT_FOUND: { status: 404, message: "errors.sale_not_found" },
  SALE_ITEM_REQUIRED: { status: 400, message: "errors.sale_item_required" },
  SALE_PAYMENT_MISMATCH: {
    status: 400,
    message: "errors.sale_payment_mismatch",
  },
  INVALID_WARRANTY_REFERENCE: {
    status: 400,
    message: "errors.invalid_warranty_reference",
  },
  INVALID_TECHNICIAN: { status: 400, message: "errors.invalid_technician" },
  AI_DISABLED: { status: 400, message: "errors.ai_disabled" },
  AI_NOT_CONFIGURED: { status: 400, message: "errors.ai_not_configured" },
  NO_SHOP_PHONE: { status: 400, message: "errors.no_shop_phone" },
  SMS_NOT_CONFIGURED: { status: 400, message: "errors.sms_not_configured" },
  SMS_SEND_FAILED: { status: 502, message: "errors.sms_send_failed" },
  JOB_CODE_OVERFLOW: { status: 500, message: "errors.job_code_overflow" },
  OUTBOX_NOT_QUEUED: { status: 409, message: "errors.outbox_not_queued" },
  CASH_SESSION_ALREADY_CLOSED: {
    status: 409,
    message: "errors.cash_session_already_closed",
  },
  CASH_SESSION_TODAY: {
    status: 409,
    message: "errors.cash_session_today",
  },
  CASH_SESSION_NOT_CLOSED: {
    status: 409,
    message: "errors.cash_session_not_closed",
  },
  BUILTIN_AGENT_DELETE: {
    status: 403,
    message: "errors.builtin_agent_delete",
  },
  FEEDBACK_NOT_CONFIGURED: {
    status: 503,
    message: "errors.feedback_not_configured",
  },
  FEEDBACK_FAILED: { status: 502, message: "errors.feedback_failed" },
  UPDATE_CONFIRMATION_UNAVAILABLE: {
    status: 503,
    message: "errors.update_confirmation_unavailable",
  },

  // ── Quotes ─────────────────────────────────────────────────────────────
  QUOTE_NOT_FOUND: { status: 404, message: "errors.quote_not_found" },
  QUOTE_ALREADY_RESPONDED: {
    status: 409,
    message: "errors.quote_already_responded",
  },
  QUOTE_SUPERSEDED: { status: 409, message: "errors.quote_superseded" },
  QUOTE_TOKEN_INVALID: {
    status: 409,
    message: "errors.quote_token_invalid",
  },

  // ── Server ─────────────────────────────────────────────────────────────
  INTERNAL_ERROR: { status: 500, message: "errors.internal_error" },
  ENCRYPTED_PAYLOAD_INVALID: {
    status: 500,
    message: "errors.encrypted_payload_invalid",
  },

  // ── Returns ────────────────────────────────────────────────────────────
  RETURN_CLAIM_NOT_FOUND: {
    status: 404,
    message: "errors.return_claim_not_found",
  },
  RETURN_CLAIM_NOT_OPEN: {
    status: 409,
    message: "errors.return_claim_not_open",
  },
  RETURN_CLAIM_FAULT_REQUIRED: {
    status: 400,
    message: "errors.return_claim_fault_required",
  },
  RETURN_CLAIM_REWORK_JOB_NOT_DELIVERED: {
    status: 409,
    message: "errors.return_claim_rework_job_not_delivered",
  },
  RETURN_CLAIM_REWORK_JOB_REQUIRED: {
    status: 409,
    message: "errors.return_claim_rework_job_required",
  },
  INVALID_CLAIMED_LINE: { status: 400, message: "errors.invalid_claimed_line" },
  REFUND_EXCEEDS_ORIGINAL: {
    status: 400,
    message: "errors.refund_exceeds_original",
  },
  ORIGINAL_JOB_NOT_DELIVERED: {
    status: 409,
    message: "errors.original_job_not_delivered",
  },
  REWORK_JOB_HAS_OPEN_CLAIM: {
    status: 409,
    message: "errors.rework_job_has_open_claim",
  },
  RETURN_CLAIM_HAS_REWORK_JOB: {
    status: 409,
    message: "errors.return_claim_has_rework_job",
  },

  // ── OficinaOS Cloud ────────────────────────────────────────────────────
  CLOUD_UNREACHABLE: { status: 502, message: "errors.cloud_unreachable" },
  CLOUD_NOT_PAIRED: { status: 400, message: "errors.cloud_not_paired" },
  CLOUD_INVALID_CODE: { status: 400, message: "errors.cloud_invalid_code" },
  CLOUD_INVALID_CREDENTIALS: {
    status: 400,
    message: "errors.cloud_invalid_credentials",
  },
  CLOUD_PAIRING_FAILED: {
    status: 502,
    message: "errors.cloud_pairing_failed",
  },
  CLOUD_TOKEN_REJECTED: {
    status: 502,
    message: "errors.cloud_token_rejected",
  },
  CLOUD_REQUEST_FAILED: {
    status: 502,
    message: "errors.cloud_request_failed",
  },
  CLOUD_STATION_NOT_FOUND: {
    status: 404,
    message: "errors.cloud_station_not_found",
  },
  CLOUD_AI_FAILED: {
    status: 502,
    message: "errors.cloud_ai_failed",
  },
  CLOUD_MODULE_REQUIRED: {
    status: 402,
    message: "errors.cloud_module_required",
  },

  // ── OficinaOS Trade ─────────────────────────────────────────────────────
  TRADE_UNREACHABLE: { status: 502, message: "errors.trade_unreachable" },
  TRADE_PAIRING_FAILED: {
    status: 502,
    message: "errors.trade_pairing_failed",
  },
  TRADE_NOT_LINKED: {
    status: 409,
    message: "errors.trade_not_linked",
  },
  TRADE_LISTING_FAILED: {
    status: 502,
    message: "errors.trade_listing_failed",
  },
  TRADE_ACCOUNT_CHANGED: {
    status: 409,
    message: "errors.trade_account_changed",
  },
  TRADE_IN_NOT_SELLABLE: {
    status: 409,
    message: "errors.trade_in_not_sellable",
  },

  // ── HTTPS na rede local ──────────────────────────────────────────────────
  LAN_HTTPS_INVALID_CERTIFICATE: {
    status: 400,
    message: "errors.lan_https_invalid_certificate",
  },
  LAN_HTTPS_KEY_MISMATCH: {
    status: 400,
    message: "errors.lan_https_key_mismatch",
  },
  LAN_HTTPS_CERTIFICATE_EXPIRED: {
    status: 400,
    message: "errors.lan_https_certificate_expired",
  },
  LAN_HTTPS_HOSTNAME_REQUIRED: {
    status: 400,
    message: "errors.lan_https_hostname_required",
  },
  LAN_HTTPS_HOSTNAME_MISMATCH: {
    status: 400,
    message: "errors.lan_https_hostname_mismatch",
  },
  LAN_HTTPS_PRO_ACTIVE: {
    status: 409,
    message: "errors.lan_https_pro_active",
  },
  LAN_HTTPS_DELETE_FAILED: {
    status: 500,
    message: "errors.lan_https_delete_failed",
  },
  LAN_HTTPS_TLS_REQUIRED: {
    status: 400,
    message: "errors.lan_https_tls_required",
  },

  // ── Intake requests (public pre-check) ───────────────────────────────────
  INTAKE_REQUEST_NOT_FOUND: {
    status: 404,
    message: "errors.intake_request_not_found",
  },
  INTAKE_REQUEST_NOT_PENDING: {
    status: 409,
    message: "errors.intake_request_not_pending",
  },
  INTAKE_REQUEST_NO_DIAGNOSTIC: {
    status: 400,
    message: "errors.intake_request_no_diagnostic",
  },

  // ── Trade-ins (compra de usados) ─────────────────────────────────────────
  TRADE_IN_NOT_FOUND: {
    status: 404,
    message: "errors.trade_in_not_found",
  },
  TRADE_IN_INVALID_STATE: {
    status: 409,
    message: "errors.trade_in_invalid_state",
  },
  TRADE_IN_SIGNATURE_REQUIRED: {
    status: 400,
    message: "errors.trade_in_signature_required",
  },
  TRADE_IN_ID_DOCUMENT_REQUIRED: {
    status: 400,
    message: "errors.trade_in_id_document_required",
  },
  TRADE_IN_RESALE_PRICE_REQUIRED: {
    status: 409,
    message: "errors.trade_in_resale_price_required",
  },
  INVENTORY_AT_ROWS_EXCLUDED: {
    status: 409,
    message: "errors.inventory_at_rows_excluded",
  },
  TRADE_IN_RESALE_PRICE_CHANGED: {
    status: 409,
    message: "errors.trade_in_resale_price_changed",
  },
  TRADE_IN_DOCUMENT_NOT_FOUND: {
    status: 404,
    message: "errors.trade_in_document_not_found",
  },
  TRADE_IN_DOCUMENT_UNREADABLE: {
    status: 422,
    message: "errors.trade_in_document_unreadable",
  },
  PRODUCT_CODE_LOCKED: {
    status: 409,
    message: "errors.product_code_locked",
  },
  DUPLICATE_PRODUCT_CODE: {
    status: 409,
    message: "errors.duplicate_product_code",
  },

  // ── Remote signature sessions (public /sign/:token page) ─────────────────
  SIGNATURE_SESSION_EXPIRED: {
    status: 410,
    message: "errors.signature_session_expired",
  },
  SIGNATURE_ALREADY_SUBMITTED: {
    status: 409,
    message: "errors.signature_already_submitted",
  },
  // The ficha drifted after the signing link was created — the signature is
  // bound to the frozen document, so a changed ficha needs a fresh link.
  SIGNATURE_STALE: {
    status: 409,
    message: "errors.signature_stale",
  },
  // Sending the link by message needs a URL the customer's phone can reach
  // from outside the shop — a cloud relay or a public APP_URL/tracking base.
  SIGNATURE_LINK_NO_REMOTE: {
    status: 400,
    message: "errors.signature_link_no_remote",
  },
  SIGNATURE_LINK_NO_CHANNEL: {
    status: 400,
    message: "errors.signature_link_no_channel",
  },

  // ── Loaner devices (equipamento de empréstimo) ─────────────────────────
  LOANER_DEVICE_NOT_FOUND: {
    status: 404,
    message: "errors.loaner_device_not_found",
  },
  LOANER_DEVICE_UNAVAILABLE: {
    status: 409,
    message: "errors.loaner_device_unavailable",
  },
  LOANER_DEVICE_INACTIVE: {
    status: 400,
    message: "errors.loaner_device_inactive",
  },
  LOANER_NOT_ACTIVE: {
    status: 409,
    message: "errors.loaner_not_active",
  },
  // Identity fields (label/brand/model/IMEI) can't be edited while the unit
  // is out — the printed responsibility term would change under the loan.
  LOANER_UNIT_ON_LOAN: {
    status: 409,
    message: "errors.loaner_unit_on_loan",
  },

  // ── Part-request board (procuro-peça, Pro module: market) ──────────────
  PART_REQUEST_NOT_FOUND: {
    status: 404,
    message: "errors.part_request_not_found",
  },
  RATE_LIMITED: {
    status: 429,
    message: "errors.rate_limited",
  },

  // ── Direct network printing (ESC/POS) ──────────────────────────────────
  PRINTER_NOT_CONFIGURED: {
    status: 400,
    message: "errors.printer_not_configured",
  },
  PRINTER_UNREACHABLE: {
    status: 502,
    message: "errors.printer_unreachable",
  },

  // ── Supplier invoices (Pro module: invoicing — QR da AT) ───────────────
  SUPPLIER_INVOICE_DUPLICATE: {
    status: 409,
    message: "errors.supplier_invoice_duplicate",
  },
  SUPPLIER_INVOICE_TOTAL_MISMATCH: {
    status: 409,
    message: "errors.supplier_invoice_total_mismatch",
  },
  SUPPLIER_INVOICE_UNSUPPORTED_DOCUMENT: {
    status: 400,
    message: "errors.supplier_invoice_unsupported_document",
  },
  SUPPLIER_INVOICE_CANCELLED_DOCUMENT: {
    status: 400,
    message: "errors.supplier_invoice_cancelled_document",
  },

  // ── Invoicing (Pro module: invoicing — InvoiceXpress) ──────────────────
  INVOICING_NOT_CONFIGURED: {
    status: 400,
    message: "errors.invoicing_not_configured",
  },
  INVOICING_PROVIDER_FAILED: {
    status: 502,
    message: "errors.invoicing_provider_failed",
  },
  // IDs gravados da série/método de pagamento/imposto deixaram de existir
  // no serviço ligado — recusa pré-escrita, segura de repetir após correção.
  INVOICING_CONFIG_STALE: {
    status: 422,
    message: "errors.invoicing_config_stale",
  },
  // Resultado desconhecido (timeout/rede): o doc fiscal pode já existir no
  // provider — o utilizador deve verificar antes de tentar de novo.
  INVOICING_OUTCOME_UNKNOWN: {
    status: 502,
    message: "errors.invoice_outcome_unknown",
  },
  // Gravação de credenciais/configuração possivelmente aplicada na Cloud
  // mas com resposta perdida ou falha local a seguir — o operador tem de
  // reconciliar o estado efetivo antes de retomar emissões.
  INVOICING_SAVE_OUTCOME_UNKNOWN: {
    status: 502,
    message: "errors.invoicing_save_outcome_unknown",
  },
  ALREADY_INVOICED: {
    status: 409,
    message: "errors.already_invoiced",
  },
  // Emissão com saldo em falta: a FR/FS certifica o valor total — emitir
  // sem cobrança completa declarava ao fisco dinheiro que não entrou.
  INVOICE_BALANCE_DUE: {
    status: 409,
    message: "errors.invoice_balance_due",
  },
  // Alterações financeiras (serviços, peças, preços, pagamentos) numa
  // reparação/venda já faturada — a correção fiscal é nota de crédito.
  JOB_INVOICED: {
    status: 409,
    message: "errors.job_invoiced",
  },
  // Emissão encalhada (crash) a ser confirmada no InvoiceXpress e o
  // provider não respondeu — a mutação fica bloqueada até ser possível
  // confirmar se o documento fiscal existe.
  INVOICE_CONFIRMING: {
    status: 409,
    message: "errors.invoice_confirming",
  },
  // Rascunho deixado por emissão interrompida — quem não tem permissão
  // de faturação não o pode concluir/apagar; fica bloqueado até um
  // utilizador autorizado o resolver no ecrã Faturar.
  INVOICE_DRAFT_PENDING: {
    status: 409,
    message: "errors.invoice_draft_pending",
  },
  // Conta ou chave recusadas pelo InvoiceXpress no teste de ligação ao
  // gravar as definições (401/403/404 do provider).
  INVOICING_CONNECTION_REJECTED: {
    status: 400,
    message: "errors.invoicing_connection_rejected",
  },
  // O imposto normal da região fiscal não existe na conta InvoiceXpress —
  // nada é emitido porque o provider aplicaria o imposto errado.
  INVOICING_REGION_TAX_MISSING: {
    status: 400,
    message: "errors.invoicing_region_tax_missing",
  },
  // Nenhum imposto real escolhido para a conta de faturação ligada — a
  // emissão falha antes de chamar o create do serviço.
  INVOICING_TAX_NOT_SELECTED: {
    status: 400,
    message: "errors.invoicing_tax_not_selected",
  },
  MOLONI_NOT_CONFIGURED: {
    status: 503,
    message: "errors.moloni_not_configured",
  },
  INVOICING_NEEDS_REAUTH: {
    status: 409,
    message: "errors.invoicing_needs_reauth",
  },
  INVOICING_PENDING_ISSUANCE: {
    status: 409,
    message: "errors.invoicing_pending_issuance",
  },
  INVOICING_CAPABILITY_UNAVAILABLE: {
    status: 409,
    message: "errors.invoicing_capability_unavailable",
  },
  INVOICING_DOCUMENT_DRAFT: {
    status: 409,
    message: "errors.invoicing_document_draft",
  },
  PASSWORD_CHANGE_REQUIRED: {
    status: 403,
    message: "errors.password_change_required",
  },
  EMAIL_NOT_CONFIGURED: {
    status: 503,
    message: "errors.email_not_configured",
  },
  DEMO_DISABLED: {
    status: 403,
    message: "errors.demo_disabled",
  },
  DEMO_QUOTA_EXCEEDED: {
    status: 429,
    message: "errors.demo_quota_exceeded",
  },
} as const;

export type ErrorCode = keyof typeof ERRORS;
