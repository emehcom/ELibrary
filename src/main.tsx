import React from "react";
import ReactDOM from "react-dom/client";
import { HashRouter } from "react-router-dom";
import App from "./App";
import { AuthProvider } from "./auth/AuthProvider";
import "./styles.css";
import { updateAndroidStatusBar } from "./lib/androidSystemBars";

const darkMode = window.localStorage.getItem("elibrary-theme") === "dark";
if (darkMode) {
  document.documentElement.dataset.theme = "dark";
}
updateAndroidStatusBar(darkMode);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <HashRouter>
      <AuthProvider>
        <App />
      </AuthProvider>
    </HashRouter>
  </React.StrictMode>,
);