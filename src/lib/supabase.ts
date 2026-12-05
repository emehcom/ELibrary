import { createClient } from "@supabase/supabase-js";
import { Capacitor } from "@capacitor/core";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as
  | string
  | undefined;

const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as
  | string
  | undefined;

export const isSupabaseConfigured = Boolean(
  supabaseUrl && supabaseAnonKey
);

export const supabase = createClient(
  supabaseUrl || "https://placeholder.supabase.co",
  supabaseAnonKey || "placeholder-anon-key",
  {
    auth: {
      // Web uses PKCE for stronger callback security. Android uses implicit
      // token delivery because an external email browser cannot share a PKCE
      // verifier stored inside the WebView.
      flowType: Capacitor.isNativePlatform() ? "implicit" : "pkce",
      persistSession: true,
      autoRefreshToken: true,
      // AuthCallback validates and exchanges callback tokens explicitly.
      detectSessionInUrl: false,
    },
  }
);