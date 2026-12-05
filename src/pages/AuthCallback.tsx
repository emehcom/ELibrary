import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { supabase } from "../lib/supabase";

function getCallbackValues() {
  const search = new URLSearchParams(window.location.search);
  const rawHash = window.location.hash.replace(/^#/, "");
  const hashParams = new URLSearchParams();
  for (const hashSegment of rawHash.split("#")) {
    const queryPart = hashSegment.includes("?")
      ? hashSegment.slice(hashSegment.indexOf("?") + 1)
      : hashSegment.includes("=")
        ? hashSegment
        : "";
    if (queryPart) {
      const segmentParams = new URLSearchParams(queryPart);
      segmentParams.forEach((value, name) => hashParams.set(name, value));
    }
  }

  const get = (name: string) =>
    search.get(name) ?? hashParams.get(name);

  return {
    flow: get("flow"),
    code: get("code"),
    accessToken: get("access_token"),
    refreshToken: get("refresh_token"),
    error: get("error"),
    errorCode: get("error_code"),
    errorDescription: get("error_description"),
  };
}

export default function AuthCallback() {
  const navigate = useNavigate();
  const [message, setMessage] = useState("Validating your authentication link…");

  useEffect(() => {
    let cancelled = false;

    async function processCallback() {
      const values = getCallbackValues();

      if (values.error) {
        const description = values.errorDescription
          ? values.errorDescription.replace(/\+/g, " ")
          : values.errorCode === "otp_expired"
            ? "This authentication link has expired."
            : "This authentication link is invalid or has already been used.";
        if (!cancelled) setMessage(description);
        if (values.flow === "recovery") {
          sessionStorage.removeItem("elibrary-recovery-user-id");
          window.setTimeout(() => navigate("/reset-password?status=invalid", { replace: true }), 800);
        }
        return;
      }

      if (values.flow !== "signup" && values.flow !== "recovery") {
        if (!cancelled) setMessage("This authentication link is missing its intended flow.");
        return;
      }

      // A callback must not inherit or preserve a session belonging to another
      // account. Clear the local session before validating the callback token.
      await supabase.auth.signOut({ scope: "local" });

      let authError: Error | null = null;

      if (values.code) {
        const { error } = await supabase.auth.exchangeCodeForSession(values.code);
        authError = error;
      } else if (values.accessToken && values.refreshToken) {
        const { error } = await supabase.auth.setSession({
          access_token: values.accessToken,
          refresh_token: values.refreshToken,
        });
        authError = error;
      } else {
        const { data: existing } = await supabase.auth.getSession();
        if (!existing.session) {
          authError = new Error("No valid authentication session was found.");
        }
      }

      if (authError) {
        if (!cancelled) setMessage("This authentication link is invalid, expired, or has already been used.");
        if (values.flow === "recovery") {
          sessionStorage.removeItem("elibrary-recovery-user-id");
          window.setTimeout(() => navigate("/reset-password?status=invalid", { replace: true }), 800);
        }
        return;
      }

      const { data: userData, error: userError } =
        await supabase.auth.getUser();

      if (userError || !userData.user) {
        await supabase.auth.signOut({ scope: "local" });
        sessionStorage.removeItem("elibrary-recovery-user-id");
        if (!cancelled) setMessage("The authenticated account could not be verified.");
        return;
      }

      if (values.flow === "recovery") {
        sessionStorage.setItem("elibrary-recovery-user-id", userData.user.id);
        navigate("/reset-password?mode=recovery", { replace: true });
      } else {
        navigate("/dashboard", { replace: true });
      }
    }

    void processCallback();
    return () => {
      cancelled = true;
    };
  }, [navigate]);

  return (
    <div className="screen-center">
      <div className="spinner" />
      <p>{message}</p>
    </div>
  );
}
