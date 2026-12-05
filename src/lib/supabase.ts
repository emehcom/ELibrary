import { createClient } from "@supabase/supabase-js";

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
      flowType: "pkce",
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  }
);

export const recoverySupabase = createClient(
  supabaseUrl || "https://placeholder.supabase.co",
  supabaseAnonKey || "placeholder-anon-key",
  {
    auth: {
      flowType: "pkce",
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
      storageKey: "elibrary-recovery-auth",
      ...(typeof window === "undefined" ? {} : { storage: window.sessionStorage }),
    },
  },
);

let recoveryOperationQueue: Promise<void> = Promise.resolve();

export function withRecoverySession<T>(operation: () => Promise<T>): Promise<T> {
  const result = recoveryOperationQueue.then(operation, operation);
  recoveryOperationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}