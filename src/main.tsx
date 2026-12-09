import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import React from "react";
import ReactDOM from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { BrowserRouter } from "react-router";
import "@fontsource-variable/material-symbols-outlined/full.css";
import App from "./app";
import { ErrorBoundary } from "./components/error-boundary";
import { AppToaster } from "./components/ui/app-toaster";
import i18n from "./i18n";
import { installErrorBuffer } from "./lib/error-buffer";
import { clearLegacyInboxComposerDrafts } from "./lib/inbox-composer-drafts";
import "./app.css";

installErrorBuffer();
clearLegacyInboxComposerDrafts();

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element not found");
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <I18nextProvider i18n={i18n}>
        <BrowserRouter>
          <App />
          <AppToaster />
        </BrowserRouter>
      </I18nextProvider>
    </ErrorBoundary>
  </React.StrictMode>
);

// PWA: only in production over a secure context (HTTPS — e.g. behind the
// Cloudflare Tunnel). Plain-HTTP LAN installs skip registration entirely.
if (
  import.meta.env.PROD &&
  window.isSecureContext &&
  "serviceWorker" in navigator
) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}

if (Capacitor.isNativePlatform()) {
  CapacitorApp.addListener("backButton", ({ canGoBack }) => {
    if (canGoBack) {
      window.history.back();
    } else {
      CapacitorApp.exitApp();
    }
  });
}
