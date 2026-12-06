import { useTranslation } from "react-i18next";
import { Icon } from "@/components/ui/icon";
import { isInsecureLanHttp } from "@/lib/is-insecure-lan";

export default function InsecureDownloadNote({
  className = "",
}: {
  className?: string;
}) {
  const { t } = useTranslation();
  if (!isInsecureLanHttp()) {
    return null;
  }
  return (
    <p className={`flex items-start gap-1.5 text-warning text-xs ${className}`}>
      <Icon className="mt-0.5 shrink-0" name="warning" size="sm" />
      <span>{t("download_insecure_note")}</span>
    </p>
  );
}
