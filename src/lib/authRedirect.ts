import { Capacitor } from "@capacitor/core";

export function getAuthRedirect(flow: "signup" | "recovery") {
  if (Capacitor.isNativePlatform()) {
    return `https://myelibrary.org/auth/callback?flow=${flow}`;
  }

  return `${window.location.origin}/#/auth/callback?flow=${flow}`;
}
