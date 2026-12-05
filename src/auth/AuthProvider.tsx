import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { useNavigate } from "react-router-dom";
import { supabase } from "../lib/supabase";

type AuthContextValue = {
  session: Session | null;
  user: User | null;
  role: "user" | "admin" | null;
  accountStatus: "active" | "deactivated" | null;
  displayName: string | null;
  recoveryEventPending: boolean;
  loading: boolean;
  refreshAccount: () => Promise<void>;
};
const AuthContext = createContext<AuthContextValue>({ session: null, user: null, role: null, accountStatus: null, displayName: null, recoveryEventPending: false, loading: true, refreshAccount: async () => {} });

export function AuthProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [session, setSession] = useState<Session | null>(null);
  const [role, setRole] = useState<"user" | "admin" | null>(null);
  const [accountStatus, setAccountStatus] = useState<"active" | "deactivated" | null>(null);
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [recoveryEventPending, setRecoveryEventPending] = useState(false);
  const [loading, setLoading] = useState(true);

  async function refreshAccount(currentUser?: User | null) {
    const target = currentUser === undefined ? session?.user : currentUser;
    if (!target) { setRole(null); setAccountStatus(null); setDisplayName(null); return; }
    const [{ data: roleRow }, { data: profile }] = await Promise.all([
      supabase.from("user_roles").select("role").eq("user_id", target.id).maybeSingle(),
      supabase.from("profiles").select("status,display_name").eq("id", target.id).maybeSingle(),
    ]);
    setRole(roleRow?.role === "admin" ? "admin" : "user");
    setAccountStatus(profile?.status === "deactivated" ? "deactivated" : "active");
    setDisplayName(profile?.display_name ?? null);
  }

  useEffect(() => {
    let mounted = true;
    supabase.auth.getSession().then(async ({ data, error }) => {
      if (error) console.error("Could not restore session:", error.message);
      if (!mounted) return;
      setSession(data.session);
      await refreshAccount(data.session?.user ?? null);
      if (mounted) setLoading(false);
    });
    const { data: listener } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (event === "PASSWORD_RECOVERY") {
        setRecoveryEventPending(true);
      } else if (event === "SIGNED_OUT" || event === "USER_UPDATED") {
        setRecoveryEventPending(false);
      }
      setSession(nextSession);
      // Fetch role/status after the auth event before protected admin routes render.
      queueMicrotask(() => { void refreshAccount(nextSession?.user ?? null).finally(() => setLoading(false)); });
    });
    let appListener: { remove: () => Promise<void> } | undefined;
    if (Capacitor.isNativePlatform()) {
      void App.addListener("appUrlOpen", ({ url }) => {
        try {
          const parsed = new URL(url);
          const callbackParams = new URLSearchParams(parsed.searchParams);
          new URLSearchParams(parsed.hash.replace(/^#/, "")).forEach(
            (value, name) => callbackParams.set(name, value),
          );
          const flow = callbackParams.get("flow");
          const query = callbackParams.toString();
          if (flow === "signup" || flow === "recovery") {
            navigate(`/auth/callback?${query}`, { replace: true });
          }
        } catch (error) {
          console.error("Could not process authentication deep link:", error);
        }
      }).then((listener) => {
        appListener = listener;
      });
    }
    return () => {
      mounted = false;
      listener.subscription.unsubscribe();
      if (appListener) void appListener.remove();
    };
  }, [navigate]);

  return <AuthContext.Provider value={{ session, user: session?.user ?? null, role, accountStatus, displayName, recoveryEventPending, loading, refreshAccount: () => refreshAccount() }}>{children}</AuthContext.Provider>;
}
export function useAuth() { return useContext(AuthContext); }
