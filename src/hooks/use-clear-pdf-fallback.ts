import { useEffect, useRef } from "react";
import { replacePdfObjectUrl } from "@/lib/open-pdf";

/** Limpa um fallback `blob:` quando a seleção que gerou o PDF muda. */
export function useClearPdfFallbackOnChange(
  selection: unknown,
  setUrl: React.Dispatch<React.SetStateAction<string | null>>
) {
  const previous = useRef(selection);
  useEffect(() => {
    if (Object.is(previous.current, selection)) {
      return;
    }
    previous.current = selection;
    setUrl((current) => replacePdfObjectUrl(current, null));
  }, [selection, setUrl]);
}
