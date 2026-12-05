import { Capacitor } from "@capacitor/core";

export function getAuthRedirect(flow: "signup" | "recovery") {
  if (Capacitor.isNativePlatform()) {
    return `org.myelibrary.app://auth/callback?flow=${flow}`;
  }

  return `${window.location.origin}/#/auth/callback?flow=${flow}`;
}
