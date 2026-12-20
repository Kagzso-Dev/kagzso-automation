import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { AuthProvider } from "./lib/auth";
import { ConfirmProvider } from "./components/confirm";
import { ToastProvider } from "./components/toast";
import { App } from "./App";
import { cachedAppName } from "./lib/branding";
import { preferredLanguage, showLanguage } from "./i18n";
import "./index.css";
import "./i18n/i18n.css";

// Tab title = the remembered app name from the first frame (Settings → Branding).
document.title = cachedAppName();

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 10_000 } },
});

const start = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <ToastProvider>
            <ConfirmProvider>
              <App />
            </ConfirmProvider>
          </ToastProvider>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </React.StrictMode>,
);

// The reader's language is ready before the first frame, so English doesn't flash first. If it can't load: English.
void showLanguage(preferredLanguage())
  .catch(() => undefined)
  .then(start);
