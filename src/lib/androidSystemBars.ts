import { Capacitor, registerPlugin } from "@capacitor/core";

interface AndroidSystemBarsPlugin {
  setDarkMode(options: { darkMode: boolean }): Promise<void>;
}

const AndroidSystemBars =
  registerPlugin<AndroidSystemBarsPlugin>("SystemBars");

export function updateAndroidStatusBar(darkMode: boolean) {
  if (Capacitor.getPlatform() !== "android") return;

  void AndroidSystemBars.setDarkMode({ darkMode }).catch((error: unknown) => {
    console.error("Could not update Android status bar appearance:", error);
  });
}
