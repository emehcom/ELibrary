
import { useState, type FormEvent } from "react";
import { BookOpen } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { supabase, isSupabaseConfigured } from "../lib/supabase";
import { getAuthRedirect } from "../lib/authRedirect";
import { useNotifications } from "../components/NotificationProvider";
import { safeErrorMessage, logSafeError } from "../lib/errors";

export default function Signup() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const navigate = useNavigate();
  const { notify } = useNotifications();

  async function resendConfirmation() {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) return;
    setResending(true);
    setError("");
    setNotice("");
    try {
      const { error: resendError } = await supabase.auth.resend({
        type: "signup",
        email: normalizedEmail,
        options: { emailRedirectTo: getAuthRedirect("signup") },
      });
      if (resendError) {
        const message = resendError.status === 429
          ? "Too many verification emails were requested. Please wait before trying again."
          : safeErrorMessage(
              resendError,
              "Unable to request another verification email right now.",
            );
        setError(message);
        notify(message, "error");
      }
      else setNotice("A new verification email has been requested. Check your inbox and spam folder.");
    } catch (error) {
      logSafeError("Verification email request failed:", error);
      const message = safeErrorMessage(
        error,
        "Unable to request another verification email right now.",
      );
      setError(message);
      notify(message, "error");
    } finally {
      setResending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setNotice("");

    const normalizedEmail = email.trim().toLowerCase();

    if (!isSupabaseConfigured) {
      const message = "Account creation is temporarily unavailable. Please try again later.";
      setError(message);
      notify(message, "error");
      return;
    }

    if (password.length < 12) {
      const message = "Use a password with at least 12 characters.";
      setError(message);
      notify(message, "error");
      return;
    }

    setBusy(true);

    try {
      const { data, error: authError } = await supabase.auth.signUp({
        email: normalizedEmail,
        password,
        options: {
          data: { display_name: name.trim() },
          emailRedirectTo: getAuthRedirect("signup"),
        },
      });

      if (authError) {
        const message = authError.status === 429
          ? "Too many account or verification requests. Please wait before trying again."
          : safeErrorMessage(
              authError,
              "We couldn't create your account. Please try again.",
            );
        setError(message);
        notify(message, "error");
        return;
      }

      if (data.session) {
        navigate("/dashboard", { replace: true });
        return;
      }

      setNotice(
        "Your account request was submitted. Check your email and spam folder, then click the confirmation link to activate your account."
      );
    } catch (error) {
      logSafeError("Account creation failed:", error);
      const message = safeErrorMessage(
        error,
        "Something went wrong while creating your account. Please try again.",
      );
      setError(message);
      notify(message, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-layout">
      <section className="auth-art">
        <Link to="/" className="brand brand-light">
          <span className="brand-mark"><BookOpen size={19} /></span>
          <span>elibrary<span className="brand-period">.</span></span>
        </Link>
        <div className="art-copy">
          <span className="eyebrow light-eyebrow">A LIBRARY THAT GROWS WITH YOU</span>
          <h1>Read more.<br /><em>Discover more.</em></h1>
          <p>One account to find books, share your own, and keep your place.</p>
        </div>
        <div className="art-bottom">
          <span>YOUR STORIES BELONG HERE</span>
          <span>01 — ∞</span>
        </div>
      </section>

      <section className="auth-panel">
        <div className="auth-form-wrap">
          <div className="mobile-brand"><BookOpen size={20} /> elibrary.</div>
          <span className="eyebrow">JOIN THE LIBRARY</span>
          <h2>Create your account</h2>
          <p className="muted">Read, discover, and share books with one account.</p>

          <form onSubmit={submit} className="form-stack">
            <label>
              Your name
              <input
                required
                autoComplete="name"
                placeholder="How should we call you?"
                value={name}
                onChange={e => setName(e.target.value)}
              />
            </label>

            <label>
              Email address
              <input
                required
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                value={email}
                onChange={e => setEmail(e.target.value)}
              />
            </label>

            <label>
              Password
              <input
                required
                type="password"
                autoComplete="new-password"
                minLength={12}
                placeholder="At least 12 characters"
                value={password}
                onChange={e => setPassword(e.target.value)}
              />
            </label>

            {error && <div className="alert error">{error}</div>}
            {notice && <div className="alert success">{notice}</div>}
            {notice && (
              <button
                type="button"
                className="link-button"
                disabled={resending}
                onClick={() => void resendConfirmation()}
              >
                {resending ? "Sending…" : "Resend verification email"}
              </button>
            )}

            <button className="button button-primary button-full" disabled={busy}>
              {busy ? "Creating account…" : "Create account"} <span>↗</span>
            </button>
          </form>

          <p className="auth-switch">
            Already have an account? <Link to="/login">Sign in</Link>
          </p>
          <p className="auth-legal">
            By creating an account, you agree to respect copyright and platform guidelines.
          </p>
        </div>
      </section>
    </div>
  );
}
