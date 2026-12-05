import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { Session } from "@supabase/supabase-js";
import {
  recoverySupabase,
  supabase,
  withRecoverySession,
} from "../lib/supabase";
import { useNotifications } from "../components/NotificationProvider";
import { logSafeError } from "../lib/errors";

type CallbackResult = {
  destination?: string;
  message: string;
};

const callbackResults = new Map<string, Promise<CallbackResult>>();
const processedCallbacks = new Set<string>();

function getCallbackValues() {
  const params = new URLSearchParams(window.location.search);
  const rawHash = window.location.hash.replace(/^#/, "");

  for (const segment of rawHash.split("#")) {
    const queryIndex = segment.indexOf("?");
    const query = queryIndex >= 0
      ? segment.slice(queryIndex + 1)
      : segment.includes("=")
        ? segment
        : "";
    new URLSearchParams(query).forEach((value, key) => {
      if (!params.has(key)) params.set(key, value);
    });
  }

  const type = params.get("type");
  const flow = params.get("flow") ??
    (type === "recovery" ? "recovery" : type === "signup" ? "signup" : null);

  return {
    flow,
    type,
    tokenHash: params.get("token_hash"),
    code: params.get("code"),
    error: params.get("error"),
    errorCode: params.get("error_code"),
  };
}

function invalidResult(flow: string | null, message: string): CallbackResult {
  return {
    destination: flow === "recovery"
      ? "/reset-password?status=invalid"
      : undefined,
    message,
  };
}

async function validateCallback(): Promise<CallbackResult> {
  const values = getCallbackValues();

  if (values.flow === "recovery") {
    return withRecoverySession(async () => {
      let result: CallbackResult;
      try {
        result = await validateCallbackValues(values, recoverySupabase);
      } catch (error) {
        await clearRecoverySession();
        throw error;
      }
      if (result.destination !== "/reset-password?mode=recovery") {
        await clearRecoverySession();
      }
      return result;
    });
  }

  return validateCallbackValues(values, supabase);
}

async function clearRecoverySession() {
  const { error } = await recoverySupabase.auth.signOut({ scope: "local" });
  if (error) {
    logSafeError("Could not clear the recovery session:", error);
    throw error;
  }
}

async function validateCallbackValues(
  values: ReturnType<typeof getCallbackValues>,
  client: typeof supabase,
): Promise<CallbackResult> {
  if (values.error) {
    return invalidResult(
      values.flow,
      values.errorCode === "otp_expired"
        ? "This authentication link has expired."
        : "This authentication link is invalid or has already been used.",
    );
  }

  if (values.flow !== "signup" && values.flow !== "recovery") {
    return invalidResult(null, "This authentication link is missing its intended flow.");
  }

  let session: Session | null = null;

  if (values.tokenHash) {
    const allowedTypes = values.flow === "recovery"
      ? ["recovery"]
      : ["email", "signup"];
    if (!values.type || !allowedTypes.includes(values.type)) {
      return invalidResult(values.flow, "This authentication link has an invalid type.");
    }

    const { data, error } = await client.auth.verifyOtp({
      token_hash: values.tokenHash,
      type: values.type,
    });
    if (error) {
      return invalidResult(
        values.flow,
        "This authentication link is invalid, expired, or has already been used.",
      );
    }
    session = data.session;
  } else if (values.code) {
    const { data, error } = await client.auth.exchangeCodeForSession(values.code);
    if (error) {
      return invalidResult(
        values.flow,
        "This authentication link is invalid, expired, or has already been used.",
      );
    }
    session = data.session;
  } else {
    return invalidResult(
      values.flow,
      "This link does not contain a supported authentication credential. Request a fresh email.",
    );
  }

  if (!session) {
    return invalidResult(
      values.flow,
      "The authentication link did not establish a valid session.",
    );
  }

  const { data: userData, error: userError } = await client.auth.getUser();
  if (
    userError ||
    !userData.user ||
    userData.user.id !== session.user.id
  ) {
    if (values.flow === "signup") {
      await client.auth.signOut({ scope: "local" });
    }
    return invalidResult(
      values.flow,
      "The authenticated account could not be securely verified.",
    );
  }

  return values.flow === "recovery"
    ? {
        destination: "/reset-password?mode=recovery",
        message: "Recovery link validated.",
      }
    : { destination: "/dashboard", message: "Email verified." };
}

function getCallbackResult() {
  const url = window.location.href;
  if (processedCallbacks.has(url)) {
    return Promise.resolve(
      invalidResult(
        getCallbackValues().flow,
        "This authentication link has already been processed. Request a fresh email if needed.",
      ),
    );
  }
  const existingResult = callbackResults.get(url);
  if (existingResult) return existingResult;

  const result = validateCallback();
  callbackResults.set(url, result);
  void result.then(
    () => {
      processedCallbacks.add(url);
      callbackResults.delete(url);
    },
    () => {
      callbackResults.delete(url);
    },
  );
  return result;
}

export default function AuthCallback() {
  const navigate = useNavigate();
  const { notifyError } = useNotifications();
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
        logSafeError("Could not validate authentication callback:", error);
        if (!cancelled) {
          notifyError(
            error,
            "We could not validate this link. Please request a fresh email.",
          );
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
  }, [navigate, notifyError]);

  return (
    <div className="screen-center">
      {loading && <div className="spinner" />}
      <p>{message}</p>
      {!loading && <Link to="/login">Return to sign in</Link>}
    </div>
  );
}
