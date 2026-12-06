// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isInsecureLanDownload } from "@/lib/insecure-download";
import InsecureDownloadHint from "../insecure-download-hint";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/lib/insecure-download", () => ({
  isInsecureLanDownload: vi.fn(),
}));

describe("InsecureDownloadHint", () => {
  beforeEach(() => {
    vi.mocked(isInsecureLanDownload).mockReset();
  });

  it("mostra a nota quando a app está em HTTP na LAN", () => {
    vi.mocked(isInsecureLanDownload).mockReturnValue(true);
    render(<InsecureDownloadHint />);
    expect(screen.getByText("download_insecure_hint")).toBeInTheDocument();
  });

  it("não mostra a nota fora de HTTP na LAN", () => {
    vi.mocked(isInsecureLanDownload).mockReturnValue(false);
    const { container } = render(<InsecureDownloadHint />);
    expect(container).toBeEmptyDOMElement();
  });
});
