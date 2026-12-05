
import { useEffect, useState, type FormEvent } from "react";
import { BookOpen } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  recoverySupabase,
  withRecoverySession,
} from "../lib/supabase";
import { getAuthRedirect } from "../lib/authRedirect";
import { useAuth } from "../auth/AuthProvider";
import { useNotifications } from "../components/NotificationProvider";
import { safeErrorMessage, logSafeError } from "../lib/errors";

export default function ResetPassword() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [mode, setMode] = useState<"request" | "update">("request");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState("");
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { recoveryAuthorized, recoveryLoading, recoverySession } = useAuth();
  const { notify, notifyError } = useNotifications();

  useEffect(() => {
    if (searchParams.get("status") === "invalid") {
      setMode("request");
      setError("This password-reset link is invalid, expired, or has already been used.");
      return;
    }

    if (searchParams.get("mode") !== "recovery") return;
    if (recoveryLoading) return;
    if (!recoveryAuthorized || !recoverySession?.user) {
      setMode("request");
      setError("Open a valid password-reset link to continue, or request a fresh one.");
      return;
    }

    let active = true;
    async function validateRecoverySession() {
      await withRecoverySession(async () => {
        const { data: sessionData, error: sessionError } =
          await recoverySupabase.auth.getSession();
        const { data: userData, error: userError } =
          await recoverySupabase.auth.getUser();
        const verifiedSession = sessionData.session;
        const verifiedUser = userData.user;

        if (
          sessionError ||
          userError ||
          !recoveryAuthorized ||
          !recoverySession?.user ||
          !verifiedSession ||
          !verifiedUser ||
          recoverySession.user.id !== verifiedSession.user.id ||
          verifiedUser.id !== verifiedSession.user.id
        ) {
          if (active) {
            setMode("request");
            setError("This password-reset session is invalid or has expired. Request a fresh link.");
          }
          return;
        }

        if (active) {
          setMode("update");
          setError("");
          setNotice("Choose a new password for your Elibrary account.");
        }
      });
    }

    void validateRecoverySession().catch((validationError: unknown) => {
      logSafeError("Could not validate password-recovery session:", validationError);
      if (active) {
        setMode("request");
        const message = safeErrorMessage(
          validationError,
          "Could not validate this password-reset session. Request a fresh link.",
        );
        setError(message);
        notifyError(validationError, message);
      }
    });

    return () => {
      active = false;
    };
  }, [recoveryAuthorized, recoveryLoading, recoverySession, searchParams, notifyError]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setNotice("");
    setBusy(true);

    try {
      if (mode === "request") {
        const redirectTo = getAuthRedirect("recovery");

        const { error: resetError } = await recoverySupabase.auth.resetPasswordForEmail(
          email.trim().toLowerCase(),
          { redirectTo },
        );

        if (resetError) {
          const message = resetError.status === 429
            ? "Too many recovery emails were requested. Please wait before trying again."
            : safeErrorMessage(
                resetError,
                "We couldn't send a reset link. Please try again.",
              );
          setError(message);
          notify(message, "error");
        } else {
          setNotice(
            "If an account exists for that email, a password-reset link has been sent. Check your inbox and spam folder."
          );
        }

        return;
      }

      if (!recoveryAuthorized || !recoverySession?.user) {
        setError(
          "A valid password-reset session is required. Request a new reset link."
        );
        return;
      }

      if (password.length < 12) {
        setError("Use a password with at least 12 characters.");
        return;
      }

      if (password !== confirmPassword) {
        setError("Passwords do not match.");
        return;
      }

      const updateResult = await withRecoverySession(async () => {
        const { data: sessionData, error: sessionError } =
          await recoverySupabase.auth.getSession();
        const { data: userData, error: userError } =
          await recoverySupabase.auth.getUser();
        if (
          sessionError ||
          userError ||
          !sessionData.session ||
          !userData.user ||
          sessionData.session.user.id !== recoverySession.user.id ||
          userData.user.id !== recoverySession.user.id
        ) {
          const { error: signOutError } =
            await recoverySupabase.auth.signOut({ scope: "local" });
          return {
            error: "Your password-reset session is invalid or expired. Request a fresh link.",
            signOutError,
          };
        }

        const { data: updatedUser, error: updateError } =
          await recoverySupabase.auth.updateUser({ password });
        if (updateError) {
          return {
            error: safeErrorMessage(
              updateError,
              "We couldn't update your password. Please try again.",
            ),
            signOutError: null,
          };
        }
        if (!updatedUser.user || updatedUser.user.id !== recoverySession.user.id) {
          return {
            error: "The password update returned an unexpected account. Please contact support.",
            signOutError: null,
          };
        }

        const { error: signOutError } =
          await recoverySupabase.auth.signOut({ scope: "local" });
        return { error: null, signOutError };
      });

      if (updateResult.error) {
        setError(updateResult.error);
        notify(updateResult.error, "error");
      } else {
        setPassword("");
        setConfirmPassword("");
        navigate("/login", {
          replace: true,
          state: {
            notice: updateResult.signOutError
              ? "Your password has been updated. The recovery session could not be cleared automatically; close this page, then sign in with your new password."
              : "Your password has been updated. Sign in with your new password.",
          },
        });
      }
    } catch (submitError) {
      logSafeError("Could not complete password recovery:", submitError);
      const message = safeErrorMessage(
        submitError,
        "Could not complete password recovery. Please try again.",
      );
      setError(message);
      notifyError(submitError, message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-layout">
      <section className="auth-art">
        <Link to="/login" className="brand brand-light">
          <span className="brand-mark"><BookOpen size={19} /></span>
          <span>elibrary<span className="brand-period">.</span></span>
        </Link>
        <div className="art-copy">
          <span className="eyebrow light-eyebrow">ACCOUNT SECURITY</span>
          <h1>A fresh start.<br /><em>A secure account.</em></h1>
          <p>Reset your Elibrary password securely.</p>
        </div>
      </section>

      <section className="auth-panel">
        <div className="auth-form-wrap">
          <div className="mobile-brand"><BookOpen size={20} /> elibrary.</div>
          <span className="eyebrow">PASSWORD HELP</span>
          <h2>
            {mode === "request"
              ? "Reset your password"
              : "Choose a new password"}
          </h2>

          <form className="form-stack" onSubmit={submit}>
            {mode === "request" ? (
              <label>
                Email address
                <input
                  required
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                />
              </label>
            ) : (
              <>
                <label>
                  New password
                  <input
                    required
                    type="password"
                    autoComplete="new-password"
                    minLength={12}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="At least 12 characters"
                  />
                </label>
                <label>
                  Confirm new password
                  <input
                    required
                    type="password"
                    autoComplete="new-password"
                    minLength={12}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Enter the password again"
                  />
                </label>
              </>
            )}

            {error && <div className="alert error">{error}</div>}
            {notice && <div className="alert success">{notice}</div>}

            <button
              className="button button-primary button-full"
              disabled={busy}
            >
              {busy
                ? "Please wait…"
                : mode === "request"
                  ? "Send reset link"
                  : "Update password"}
            </button>
          </form>

          <p className="auth-switch">
  <Link to="/login">Back to sign in</Link>
</p>
        </div>
      </section>
    </div>
  );
}
