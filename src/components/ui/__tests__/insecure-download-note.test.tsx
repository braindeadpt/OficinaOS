// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import InsecureDownloadNote from "@/components/ui/insecure-download-note";
import { isInsecureLanHttp } from "@/lib/is-insecure-lan";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/lib/is-insecure-lan", () => ({
  isInsecureLanHttp: vi.fn(),
}));

describe("InsecureDownloadNote", () => {
  beforeEach(() => {
    vi.mocked(isInsecureLanHttp).mockReset();
  });

  it("mostra a nota em HTTP LAN inseguro", () => {
    vi.mocked(isInsecureLanHttp).mockReturnValue(true);
    render(<InsecureDownloadNote />);
    expect(screen.getByText("download_insecure_note")).toBeInTheDocument();
  });

  it("fica oculta fora de HTTP LAN inseguro", () => {
    vi.mocked(isInsecureLanHttp).mockReturnValue(false);
    const { container } = render(<InsecureDownloadNote />);
    expect(container).toBeEmptyDOMElement();
  });
});
