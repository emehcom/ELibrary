import { useEffect, useState, type FormEvent } from "react";
import { LogOut, Moon, Save, Sun, Trash2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider";
import { supabase } from "../lib/supabase";
import { updateAndroidStatusBar } from "../lib/androidSystemBars";
import { useNotifications } from "../components/NotificationProvider";
import { safeErrorMessage, logSafeError } from "../lib/errors";

export default function Account() {
  const { user, displayName, refreshAccount } = useAuth();
  const navigate = useNavigate();
  const { notify, notifyError } = useNotifications();
  const [name, setName] = useState(displayName ?? "");
  const [saving, setSaving] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [darkMode, setDarkMode] = useState(
    () => window.localStorage.getItem("elibrary-theme") === "dark",
  );
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const theme = darkMode ? "dark" : "light";
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem("elibrary-theme", theme);
    updateAndroidStatusBar(darkMode);
  }, [darkMode]);

  useEffect(() => {
    setName(displayName ?? "");
  }, [displayName]);

  async function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user) return;

    setSaving(true);
    setError("");
    setNotice("");
    try {
      const { data, error: updateError } = await supabase
        .from("profiles")
        .update({ display_name: name.trim() || null })
        .eq("id", user.id)
        .select("id")
        .maybeSingle();

      if (updateError) {
        const message = safeErrorMessage(updateError, "Could not save your name. Please try again.");
        setError(message);
        notify(message, "error");
        return;
      }
      if (!data) {
        setError("Your account profile could not be found. Please contact support.");
        return;
      }

      await refreshAccount();
      setNotice("Your account name has been saved.");
    } catch (saveError) {
      logSafeError("Could not save account name:", saveError);
      const message = safeErrorMessage(saveError, "Could not save your name. Please try again.");
      setError(message);
      notifyError(saveError, message);
    } finally {
      setSaving(false);
    }
  }

  async function signOut() {
    setSigningOut(true);
    setError("");
    try {
      const { error: signOutError } = await supabase.auth.signOut();
      if (signOutError) {
        const message = safeErrorMessage(signOutError, "Could not sign out. Please try again.");
        setError(message);
        notify(message, "error");
        return;
      }
      navigate("/login", { replace: true });
    } catch (signOutError) {
      logSafeError("Could not sign out:", signOutError);
      const message = safeErrorMessage(signOutError, "Could not sign out. Please try again.");
      setError(message);
      notifyError(signOutError, message);
    } finally {
      setSigningOut(false);
    }
  }

  async function deleteAccount() {
    const confirmed = window.confirm(
      "Delete your Elibrary account permanently? Your uploaded books and associated activity will also be removed. This cannot be undone.",
    );
    if (!confirmed) return;

    setDeleting(true);
    setError("");
    let deletionCompleted = false;
    try {
      const { error: deleteError } = await supabase.functions.invoke(
        "delete-account",
        { body: {} },
      );
      if (deleteError) {
        const message = safeErrorMessage(deleteError, "Could not delete your account. Please try again.");
        setError(message);
        notify(message, "error");
        return;
      }

      deletionCompleted = true;
      const { error: signOutError } = await supabase.auth.signOut();
      if (signOutError) {
        logSafeError("Account was deleted but sign out failed:", signOutError);
        notify(
          "Your account was deleted, but we couldn't finish signing you out. Please close this page.",
          "warning",
        );
      }
      navigate("/login", { replace: true });
    } catch (deleteError) {
      logSafeError("Could not delete account:", deleteError);
      if (deletionCompleted) {
        notify(
          "Your account was deleted, but we couldn't finish signing you out. Please close this page.",
          "warning",
        );
        navigate("/login", { replace: true });
        return;
      }
      const message = safeErrorMessage(deleteError, "Could not delete your account. Please try again.");
      setError(message);
      notifyError(deleteError, message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="content-page narrow-page account-page">
      <div className="page-heading">
        <div>
          <span className="eyebrow">YOUR ACCOUNT</span>
          <h1>Account settings<span className="title-period">.</span></h1>
          <p>Manage your Elibrary profile and account.</p>
        </div>
      </div>

      {error && <div className="alert error" role="alert">{error}</div>}
      {notice && <div className="alert success" role="status">{notice}</div>}

      <section className="account-settings-card account-theme-setting">
        <div>
          <strong>Dark mode</strong>
          <p>Use a darker appearance throughout Elibrary.</p>
        </div>
        <button
          type="button"
          className={`theme-switch ${darkMode ? "is-on" : ""}`}
          role="switch"
          aria-checked={darkMode}
          aria-label="Dark mode"
          onClick={() => setDarkMode((enabled) => !enabled)}
        >
          <span className="theme-switch-thumb">
            {darkMode ? <Moon size={14} /> : <Sun size={14} />}
          </span>
        </button>
      </section>

      <section className="account-settings-card account-signout">
        <div>
          <strong>Signed in as</strong>
          <p>{user?.email}</p>
        </div>
        <button
          type="button"
          className="button button-secondary"
          onClick={() => void signOut()}
          disabled={signingOut}
        >
          <LogOut size={16} />
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
      </section>

      <section className="account-danger-zone">
        <div>
          <strong>Delete your account</strong>
          <p>This permanently removes your account and your uploaded books.</p>
        </div>
        <button
          type="button"
          className="button button-danger"
          onClick={() => void deleteAccount()}
          disabled={deleting}
        >
          <Trash2 size={16} />
          {deleting ? "Deleting…" : "Delete account"}
        </button>
      </section>

      <form className="account-settings-card account-name-form form-stack" onSubmit={saveName}>
        <div>
          <strong>Your account name</strong>
          <p className="account-settings-description">
            This name will be prefilled as the author when you upload a book. You can change it for each upload.
          </p>
        </div>
        <label>
          Name
          <input
            type="text"
            autoComplete="name"
            maxLength={160}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="How should we call you?"
          />
        </label>
        <button
          type="submit"
          className="button button-primary account-save-button"
          disabled={saving || name.trim() === (displayName ?? "")}
        >
          <Save size={16} />
          {saving ? "Saving…" : "Save name"}
        </button>
      </form>
    </div>
  );
}
