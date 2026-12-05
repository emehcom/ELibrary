import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { supabase } from "../lib/supabase";

type CallbackResult = {
  destination?: string;
  message: string;
};

const callbackResults = new Map<string, Promise<CallbackResult>>();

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

async function validateCallback(): Promise<CallbackResult> {
  const values = getCallbackValues();

  if (values.error) {
    const description = values.errorDescription
      ? values.errorDescription.replace(/\+/g, " ")
      : values.errorCode === "otp_expired"
        ? "This authentication link has expired."
        : "This authentication link is invalid or has already been used.";
    sessionStorage.removeItem("elibrary-recovery-user-id");
    return {
      destination: values.flow === "recovery"
        ? "/reset-password?status=invalid"
        : undefined,
      message: description,
    };
  }

  if (values.flow !== "signup" && values.flow !== "recovery") {
    return {
      message: "This authentication link is missing its intended flow.",
    };
  }

  const { error: signOutError } = await supabase.auth.signOut({
    scope: "local",
  });
  if (signOutError) {
    return { message: "Could not safely prepare the authentication callback. Please try again." };
  }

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
    authError = new Error("No authentication token was provided.");
  }

  if (authError) {
    sessionStorage.removeItem("elibrary-recovery-user-id");
    return {
      destination: values.flow === "recovery"
        ? "/reset-password?status=invalid"
        : undefined,
      message: "This authentication link is invalid, expired, or has already been used.",
    };
  }

  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError || !userData.user) {
    await supabase.auth.signOut({ scope: "local" });
    sessionStorage.removeItem("elibrary-recovery-user-id");
    return { message: "The authenticated account could not be verified." };
  }

  if (values.flow === "recovery") {
    sessionStorage.setItem("elibrary-recovery-user-id", userData.user.id);
    return {
      destination: "/reset-password?mode=recovery",
      message: "Recovery link validated.",
    };
  }

  return { destination: "/dashboard", message: "Email verified." };
}

function getCallbackResult() {
  const url = window.location.href;
  const existingResult = callbackResults.get(url);
  if (existingResult) return existingResult;

  const result = validateCallback();
  callbackResults.set(url, result);
  return result;
}

export default function AuthCallback() {
  const navigate = useNavigate();
  const [message, setMessage] = useState("Validating your authentication link…");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    async function run() {
      try {
        const result = await getCallbackResult();
        if (cancelled) return;
        if (result.destination) {
          navigate(result.destination, { replace: true });
          return;
        }
        setMessage(result.message);
      } catch (error) {
        console.error("Could not validate authentication callback:", error);
        if (!cancelled) {
          setMessage("We could not validate this link. Please request a fresh email.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, [navigate]);

  return (
    <div className="screen-center">
      {loading && <div className="spinner" />}
      <p>{message}</p>
      {!loading && (
        <Link to="/login">Return to sign in</Link>
      )}
    </div>
  );
}
