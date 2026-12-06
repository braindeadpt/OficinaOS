import { useTranslation } from "react-i18next";
import { Icon } from "@/components/ui/icon";
import { isInsecureLanDownload } from "@/lib/insecure-download";

export default function InsecureDownloadHint({
  translationKey = "download_insecure_hint",
}: {
  translationKey?: string;
}) {
  const { t } = useTranslation();
  if (!isInsecureLanDownload()) {
    return null;
  }
  return (
    <p className="flex items-start gap-1.5 text-on-surface-variant text-xs">
      <Icon className="shrink-0" name="warning" size="sm" />
      <span>{t(translationKey)}</span>
    </p>
  );
}
