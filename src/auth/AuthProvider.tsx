import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Session, User } from "@supabase/supabase-js";
import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { useNavigate } from "react-router-dom";
import { recoverySupabase, supabase } from "../lib/supabase";
import { useNotifications } from "../components/NotificationProvider";
import { logSafeError } from "../lib/errors";

type AuthContextValue = {
  session: Session | null;
  user: User | null;
  role: "user" | "admin" | null;
  accountStatus: "active" | "deactivated" | null;
  displayName: string | null;
  recoverySession: Session | null;
  recoveryAuthorized: boolean;
  recoveryLoading: boolean;
  loading: boolean;
  refreshAccount: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue>({
  session: null,
  user: null,
  role: null,
  accountStatus: null,
  displayName: null,
  recoverySession: null,
  recoveryAuthorized: false,
  recoveryLoading: true,
  loading: true,
  refreshAccount: async () => {},
});

const CALLBACK_QUERY_KEYS = [
  "flow",
  "type",
  "token_hash",
  "code",
  "error",
  "error_code",
  "error_description",
];

export function AuthProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const { notifyError } = useNotifications();
  const sessionRef = useRef<Session | null>(null);
  const activeUserIdRef = useRef<string | null>(null);
  const authRevisionRef = useRef(0);
  const recoveryRevisionRef = useRef(0);
  const [session, setSession] = useState<Session | null>(null);
  const [role, setRole] = useState<"user" | "admin" | null>(null);
  const [accountStatus, setAccountStatus] = useState<
    "active" | "deactivated" | null
  >(null);
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [recoverySession, setRecoverySession] = useState<Session | null>(null);
  const [recoveryAuthorized, setRecoveryAuthorized] = useState(false);
  const [recoveryLoading, setRecoveryLoading] = useState(true);
  const [loading, setLoading] = useState(true);

  const loadAccount = useCallback(
    async (currentSession: Session | null, revision: number) => {
      const currentUser = currentSession?.user;
      if (!currentUser) {
        if (revision !== authRevisionRef.current) return;
        setRole(null);
        setAccountStatus(null);
        setDisplayName(null);
        setLoading(false);
        return;
      }

      const [{ data: roleRow, error: roleError }, { data: profile, error: profileError }] =
        await Promise.all([
          supabase
            .from("user_roles")
            .select("role")
            .eq("user_id", currentUser.id)
            .maybeSingle(),
          supabase
            .from("profiles")
            .select("status,display_name")
            .eq("id", currentUser.id)
            .maybeSingle(),
        ]);

      if (revision !== authRevisionRef.current) return;
      if (activeUserIdRef.current !== currentUser.id) return;

      if (roleError) {
        logSafeError("Could not load the user's role:", roleError);
      }
      if (profileError) {
        logSafeError("Could not load the user's profile:", profileError);
      }
      if (roleError || profileError) {
        notifyError(
          roleError || profileError,
          "We couldn't load your account details. Some features may be unavailable.",
        );
      }

      setRole(roleError ? null : roleRow?.role === "admin" ? "admin" : "user");
      setAccountStatus(
        profileError
          ? null
          : profile?.status === "deactivated"
            ? "deactivated"
            : "active",
      );
      setDisplayName(profileError ? null : profile?.display_name ?? null);
      setLoading(false);
    },
    [notifyError],
  );

  const refreshAccount = useCallback(async () => {
    const revision = ++authRevisionRef.current;
    await loadAccount(sessionRef.current, revision);
  }, [loadAccount]);

  useEffect(() => {
    let disposed = false;
    let appListener: { remove: () => Promise<void> } | undefined;

    async function validateRecoverySession(
      eventSession: Session | null,
      revision: number,
    ) {
      if (!eventSession) {
        if (revision === recoveryRevisionRef.current) {
          setRecoverySession(null);
          setRecoveryAuthorized(false);
          setRecoveryLoading(false);
        }
        return;
      }

      try {
        const [
          { data: sessionData, error: sessionError },
          { data: userData, error: userError },
        ] = await Promise.all([
          recoverySupabase.auth.getSession(),
          recoverySupabase.auth.getUser(),
        ]);
        if (revision !== recoveryRevisionRef.current) return;

        const restoredSession = sessionData.session;
        const valid =
          !sessionError &&
          !userError &&
          restoredSession !== null &&
          userData.user !== null &&
          restoredSession.user.id === eventSession.user.id &&
          userData.user.id === restoredSession.user.id;

        if (!valid) {
          setRecoverySession(null);
          setRecoveryAuthorized(false);
          setRecoveryLoading(false);
          if (restoredSession) {
            const { error } = await recoverySupabase.auth.signOut({
              scope: "local",
            });
            if (error) {
              logSafeError("Could not clear an invalid recovery session:", error);
              notifyError(error, "We couldn't clear the password-reset session.");
            }
          }
          return;
        }

        setRecoverySession(restoredSession);
        setRecoveryAuthorized(true);
        setRecoveryLoading(false);
      } catch (error) {
        if (revision !== recoveryRevisionRef.current) return;
        logSafeError("Could not validate the recovery session:", error);
        notifyError(error, "We couldn't validate your session. Please try again.");
        setRecoverySession(null);
        setRecoveryAuthorized(false);
        setRecoveryLoading(false);
      }
    }

    const { data: authListener } = supabase.auth.onAuthStateChange(
      (_event, nextSession) => {
        const revision = ++authRevisionRef.current;
        sessionRef.current = nextSession;
        activeUserIdRef.current = nextSession?.user.id ?? null;
        setSession(nextSession);
        setRole(null);
        setAccountStatus(null);
        setDisplayName(null);
        setLoading(true);

        queueMicrotask(() => {
          void loadAccount(nextSession, revision).catch((error: unknown) => {
            logSafeError("Could not load authenticated account details:", error);
            notifyError(
              error,
              "We couldn't load your account details. Please try again.",
            );
            if (revision === authRevisionRef.current) setLoading(false);
          });
        });
      },
    );
    const { data: recoveryListener } =
      recoverySupabase.auth.onAuthStateChange((event, nextSession) => {
        const revision = ++recoveryRevisionRef.current;
        setRecoverySession(null);
        setRecoveryAuthorized(false);
        setRecoveryLoading(true);

        if (event === "SIGNED_OUT" || !nextSession) {
          setRecoveryLoading(false);
          return;
        }

        queueMicrotask(() => {
          void validateRecoverySession(nextSession, revision);
        });
      });

    const initialRecoveryRevision = ++recoveryRevisionRef.current;
    void recoverySupabase.auth.getSession().then(
      ({ data, error }) => {
        if (initialRecoveryRevision !== recoveryRevisionRef.current) return;
        if (error) {
          logSafeError("Could not restore the recovery session:", error);
          notifyError(error, "We couldn't restore your password-reset session.");
          setRecoverySession(null);
          setRecoveryAuthorized(false);
          setRecoveryLoading(false);
          return;
        }
        void validateRecoverySession(data.session, initialRecoveryRevision);
      },
      (error: unknown) => {
        if (initialRecoveryRevision !== recoveryRevisionRef.current) return;
        logSafeError("Could not restore the recovery session:", error);
        notifyError(error, "We couldn't restore your password-reset session.");
        setRecoverySession(null);
        setRecoveryAuthorized(false);
        setRecoveryLoading(false);
      },
    );

    function handleAppUrl(url: string) {
      try {
        const parsed = new URL(url);
        if (
          parsed.protocol !== "https:" ||
          parsed.hostname !== "myelibrary.org" ||
          parsed.pathname !== "/auth/callback"
        ) {
          return;
        }

        const params = new URLSearchParams();
        const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
        for (const key of CALLBACK_QUERY_KEYS) {
          const value =
            parsed.searchParams.get(key) ?? hashParams.get(key);
          if (value) params.set(key, value);
        }
        if (params.get("flow") === "signup" || params.get("flow") === "recovery") {
          navigate(`/auth/callback?${params.toString()}`, { replace: true });
        }
      } catch (error) {
        logSafeError("Could not process authentication App Link:", error);
        notifyError(error, "We couldn't open that authentication link.");
      }
    }

    if (Capacitor.isNativePlatform()) {
      void (async () => {
        try {
          const listener = await App.addListener("appUrlOpen", ({ url }) => {
            handleAppUrl(url);
          });
          if (disposed) {
            await listener.remove();
          } else {
            appListener = listener;
          }

          const launch = await App.getLaunchUrl();
          if (launch?.url && !disposed) handleAppUrl(launch.url);
        } catch (error) {
          logSafeError("Could not register authentication App Link handling:", error);
          notifyError(error, "Authentication links are temporarily unavailable.");
        }
      })();
    }

    return () => {
      disposed = true;
      recoveryRevisionRef.current += 1;
      authListener.subscription.unsubscribe();
      recoveryListener.subscription.unsubscribe();
      if (appListener) void appListener.remove();
    };
  }, [loadAccount, navigate, notifyError]);

  return (
    <AuthContext.Provider
      value={{
        session,
        user: session?.user ?? null,
        role,
        accountStatus,
        displayName,
        recoverySession,
        recoveryAuthorized,
        recoveryLoading,
        loading,
        refreshAccount,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
