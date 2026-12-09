import QRCode from "qrcode";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import ConfirmDiscardDialog from "@/components/ui/confirm-discard-dialog";
import { Icon } from "@/components/ui/icon";
import api, { getErrorMessage } from "@/lib/api";

interface TradeStatus {
  clientId: string | null;
  connectedAt: string | null;
  linked: boolean;
  nifMasked: string | null;
  scopes: string[];
  sellerName: string | null;
}

interface PairingState {
  deviceCode: string;
  expiresIn: number;
  interval: number;
  userCode: string;
  verificationUri: string;
}

type PollResult =
  | { state: "expired" }
  | { state: "linked"; status: TradeStatus }
  | { state: "pending" };

function scopeLabel(scope: string, t: (key: string) => string): string {
  if (scope === "read") {
    return t("trade_scope_read");
  }
  if (scope === "publish") {
    return t("trade_scope_publish");
  }
  return scope;
}

export default function SettingsTradeTab({
  onToast,
}: {
  onToast: (msg: string, type: "success" | "error") => void;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<TradeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pairing, setPairing] = useState<PairingState | null>(null);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const statusGeneration = useRef(0);
  const cancelPoll = useRef<(() => void) | null>(null);

  const refresh = useCallback(async () => {
    const generation = ++statusGeneration.current;
    try {
      const res = await api.get<TradeStatus>("/settings/trade");
      if (generation === statusGeneration.current) {
        setStatus(res.data);
      }
    } catch (err) {
      if (generation === statusGeneration.current) {
        onToast(getErrorMessage(err, t("errors.generic")), "error");
      }
    } finally {
      if (generation === statusGeneration.current) {
        setLoading(false);
      }
    }
  }, [onToast, t]);

  useEffect(() => {
    refresh().catch((err) => {
      console.error("Failed to fetch Trade status:", err);
    });
  }, [refresh]);

  useEffect(() => {
    if (!pairing) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(pairing.verificationUri, { margin: 1, width: 192 })
      .then((url) => {
        if (!cancelled) {
          setQrDataUrl(url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setQrDataUrl(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pairing]);

  const announceLinked = useEffectEvent(() => {
    onToast(t("trade_connect_success"), "success");
  });
  const reportPollFailure = useEffectEvent((err?: unknown) => {
    setPairingError(
      err === undefined
        ? t("trade_pairing_expired")
        : getErrorMessage(err, t("trade_connect_failed"))
    );
  });

  useEffect(() => {
    if (!pairing) {
      return;
    }
    let stopped = false;
    let cancelling = false;
    let polling = false;
    let timer: number | undefined;

    const { deviceCode, interval } = pairing;
    function applyPollResult(result: PollResult) {
      if (result.state === "linked") {
        statusGeneration.current += 1;
        setStatus(result.status);
        setPairing(null);
        setPairingError(null);
        announceLinked();
      } else if (cancelling || result.state === "expired") {
        setPairing(null);
        if (!cancelling) {
          reportPollFailure();
        }
      } else {
        timer = window.setTimeout(poll, interval * 1000);
      }
    }

    async function poll() {
      if (stopped || cancelling) {
        return;
      }
      polling = true;
      try {
        const res = await api.post<PollResult>("/settings/trade/connect/poll", {
          deviceCode,
        });
        if (!stopped) {
          applyPollResult(res.data);
        }
      } catch (err) {
        if (!stopped) {
          setPairing(null);
          if (!cancelling) {
            reportPollFailure(err);
          }
        }
      } finally {
        polling = false;
      }
    }

    cancelPoll.current = () => {
      cancelling = true;
      window.clearTimeout(timer);
      setPairingError(null);
      // A poll already sent can still commit on the server.
      if (!polling) {
        setPairing(null);
      }
    };
    timer = window.setTimeout(poll, interval * 1000);
    return () => {
      stopped = true;
      cancelPoll.current = null;
      window.clearTimeout(timer);
    };
  }, [pairing]);

  async function handleStart() {
    statusGeneration.current += 1;
    setBusy(true);
    setPairingError(null);
    try {
      const res = await api.post<PairingState>("/settings/trade/connect/start");
      setPairing(res.data);
    } catch (err) {
      onToast(getErrorMessage(err, t("trade_connect_failed")), "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleDisconnect() {
    statusGeneration.current += 1;
    setBusy(true);
    try {
      const res = await api.delete<{ ok: true; remoteRevoked: boolean }>(
        "/settings/trade"
      );
      statusGeneration.current += 1;
      setStatus({
        clientId: null,
        connectedAt: null,
        linked: false,
        nifMasked: null,
        scopes: [],
        sellerName: null,
      });
      onToast(
        t(
          res.data.remoteRevoked
            ? "trade_disconnect_success"
            : "trade_disconnect_local_only"
        ),
        "success"
      );
    } catch (err) {
      onToast(getErrorMessage(err, t("errors.generic")), "error");
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-on-surface-variant text-sm">
        <Icon className="animate-spin" name="progress_activity" />
        {t("loading")}
      </div>
    );
  }

  const linked = status?.linked === true;

  return (
    <div className="flex max-w-xl flex-col gap-5">
      {!linked && (
        <>
          <p className="text-on-surface-variant text-sm">
            {t("trade_connect_intro")}
          </p>
          {pairingError && (
            <p
              className="rounded-xl bg-danger-soft px-4 py-3 text-danger text-sm"
              role="alert"
            >
              {pairingError}
            </p>
          )}
          {!pairing && (
            <div>
              <Button
                disabled={busy}
                icon="link"
                loading={busy}
                onClick={handleStart}
              >
                {t("trade_connect_button")}
              </Button>
            </div>
          )}
          {pairing && (
            <div className="rounded-2xl bg-surface-container-low p-4">
              <div className="mb-3 font-semibold text-on-surface text-sm">
                {t("trade_connecting_title")}
              </div>
              <p className="mb-4 text-on-surface-variant text-sm">
                {t("trade_scan_qr")}
              </p>
              <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
                {qrDataUrl ? (
                  <img
                    alt={t("trade_qr_alt")}
                    className="size-48 rounded-xl bg-white p-2"
                    height={192}
                    src={qrDataUrl}
                    width={192}
                  />
                ) : (
                  <div className="flex size-48 items-center justify-center rounded-xl bg-surface-container-high">
                    <Icon
                      className="text-[32px] text-on-surface-variant"
                      name="qr_code"
                    />
                  </div>
                )}
                <div className="flex min-w-0 flex-1 flex-col items-center gap-3 sm:items-start">
                  <div className="rounded-xl bg-surface-container-high px-5 py-3 text-center">
                    <span className="font-bold font-mono text-2xl text-on-surface tracking-[0.2em]">
                      {pairing.userCode}
                    </span>
                  </div>
                  <a
                    className="inline-flex items-center gap-1 font-medium text-link text-sm hover:underline"
                    href={pairing.verificationUri}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {t("trade_open_link")}
                    <Icon className="text-[16px]" name="open_in_new" />
                  </a>
                  <p
                    className="flex items-center gap-2 text-on-surface-variant text-sm"
                    role="status"
                  >
                    <Icon className="animate-spin" name="progress_activity" />
                    {t("trade_waiting_approval")}
                  </p>
                  <Button
                    onClick={() => cancelPoll.current?.()}
                    variant="secondary"
                  >
                    {t("trade_cancel_pairing")}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {linked && status && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="success">{t("trade_connected")}</Badge>
            {status.sellerName && (
              <span className="font-medium text-on-surface text-sm">
                {status.sellerName}
              </span>
            )}
          </div>

          <div className="rounded-2xl bg-surface-container-low p-4">
            <dl className="grid gap-3 text-sm">
              <div>
                <dt className="font-semibold text-on-surface">
                  {t("trade_account")}
                </dt>
                <dd className="mt-0.5 text-on-surface-variant">
                  {status.sellerName ?? "—"}
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-on-surface">
                  {t("trade_nif")}
                </dt>
                <dd className="mt-0.5 text-on-surface-variant">
                  {status.nifMasked ?? t("trade_nif_unavailable")}
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-on-surface">
                  {t("trade_connected_at")}
                </dt>
                <dd className="mt-0.5 text-on-surface-variant">
                  {status.connectedAt
                    ? new Date(status.connectedAt).toLocaleString()
                    : "—"}
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-on-surface">
                  {t("trade_scopes")}
                </dt>
                <dd className="mt-1 flex flex-wrap gap-2">
                  {status.scopes.map((scope) => (
                    <Badge key={scope} variant="secondary">
                      {scopeLabel(scope, t)}
                    </Badge>
                  ))}
                </dd>
              </div>
            </dl>
          </div>

          <div>
            <Button
              disabled={busy}
              icon="link_off"
              onClick={() => setConfirmDisconnect(true)}
              variant="destructive"
            >
              {t("trade_disconnect")}
            </Button>
          </div>
        </>
      )}

      {confirmDisconnect && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay">
          <ConfirmDiscardDialog
            description={t("trade_disconnect_confirm")}
            discardLabel={t("trade_disconnect")}
            keepLabel={t("cancel")}
            onDiscard={() => {
              setConfirmDisconnect(false);
              handleDisconnect();
            }}
            onKeepEditing={() => setConfirmDisconnect(false)}
            open
            title={t("trade_disconnect")}
          />
        </div>
      )}
    </div>
  );
}
