type ErrorDetails = {
  name?: string;
  message?: string;
  code?: string;
  status?: number;
};

function getErrorDetails(error: unknown): ErrorDetails {
  if (!error || typeof error !== "object") return {};
  const value = error as Record<string, unknown>;
  return {
    name: typeof value.name === "string" ? value.name : undefined,
    message: typeof value.message === "string" ? value.message : undefined,
    code:
      typeof value.code === "string" && /^[a-z0-9_-]{1,64}$/i.test(value.code)
        ? value.code
        : undefined,
    status: typeof value.status === "number" ? value.status : undefined,
  };
}

export function safeErrorMessage(
  error: unknown,
  fallback = "Something went wrong. Please try again.",
): string {
  const { name, message, code, status } = getErrorDetails(error);
  const normalizedCode = code?.toLowerCase().replace(/[-\s]/g, "_");
  const normalizedMessage = (
    message ?? (typeof error === "string" ? error : "")
  ).toLowerCase();

  if (
    name === "NetworkError" ||
    normalizedCode === "fetch_error" ||
    normalizedCode?.startsWith("econn") ||
    (/(fetch|network|connection|load failed)/i.test(normalizedMessage) &&
      (name === "TypeError" ||
        typeof error === "string" ||
        /failed|error|unavailable|refused/i.test(normalizedMessage)))
  ) {
    return "Unable to connect. Check your internet connection and try again.";
  }

  if (
    normalizedCode === "invalid_credentials" ||
    normalizedCode === "invalid_login_credentials" ||
    /invalid (login )?credentials|email or password/i.test(normalizedMessage)
  ) {
    return "The email or password is incorrect. Please try again.";
  }
  if (normalizedCode === "email_not_confirmed") {
    return "Please confirm your email address before signing in.";
  }
  if (
    normalizedCode === "user_already_exists" ||
    normalizedCode === "email_exists" ||
    /already (registered|exists)/i.test(normalizedMessage)
  ) {
    return "An account with this email already exists. Try signing in instead.";
  }
  if (
    normalizedCode === "weak_password" ||
    normalizedCode === "password_too_short" ||
    /password.{0,30}(weak|too short|at least)/i.test(normalizedMessage)
  ) {
    return "Choose a stronger password and try again.";
  }
  if (
    normalizedCode === "over_email_send_rate_limit" ||
    normalizedCode === "over_request_rate_limit" ||
    status === 429
  ) {
    return "Too many requests. Please wait a moment before trying again.";
  }
  if (normalizedCode === "otp_expired") {
    return "This link has expired. Request a fresh email and try again.";
  }

  return fallback;
}

export function logSafeError(context: string, error: unknown) {
  const { name, code, status } = getErrorDetails(error);
  console.error(context, {
    ...(name && /^[a-z][a-z0-9_]{0,63}$/i.test(name) ? { name } : {}),
    ...(code ? { code } : {}),
    ...(status !== undefined && Number.isFinite(status) ? { status } : {}),
  });
}
