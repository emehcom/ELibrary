import React from "react";
import ReactDOM from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { Capacitor } from "@capacitor/core";
import App from "./App";
import { AuthProvider } from "./auth/AuthProvider";
import ErrorBoundary from "./components/ErrorBoundary";
import { NotificationProvider } from "./components/NotificationProvider";
import "./styles.css";
import { updateAndroidStatusBar } from "./lib/androidSystemBars";

if (
  !Capacitor.isNativePlatform() &&
  window.location.pathname === "/auth/callback"
) {
  window.history.replaceState(
    window.history.state,
    "",
    `/#/auth/callback${window.location.search}${window.location.hash}`,
  );
}

const darkMode = window.localStorage.getItem("elibrary-theme") === "dark";
if (darkMode) {
  document.documentElement.dataset.theme = "dark";
}
updateAndroidStatusBar(darkMode);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <NotificationProvider>
      <ErrorBoundary>
        <HashRouter>
          <AuthProvider>
            <App />
          </AuthProvider>
        </HashRouter>
      </ErrorBoundary>
    </NotificationProvider>
  </React.StrictMode>,
);