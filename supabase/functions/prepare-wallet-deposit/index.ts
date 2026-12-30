import { corsHeaders } from "../_shared/cors.ts";
import {
  formatMinorAmount,
  getEnabledCurrencyMinorUnit,
} from "../_shared/flutterwave.ts";
import {
  isResponse,
  isUuid,
  jsonResponse,
  parseJsonObject,
  requireMarketplaceUser,
} from "../_shared/marketplace.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  const context = await requireMarketplaceUser(req);
  if (isResponse(context)) return context;

  let body: Record<string, unknown> | null;
  try {
    body = parseJsonObject(await req.json());
  } catch {
    return jsonResponse({ error: "Invalid request body" }, 400);
  }
  if (
    !body || !isUuid(body.idempotencyKey) ||
    typeof body.amountMinor !== "number" ||
    !Number.isSafeInteger(body.amountMinor) || body.amountMinor <= 0 ||
    typeof body.currency !== "string" || !/^[A-Z]{3}$/.test(body.currency)
  ) {
    return jsonResponse({ error: "Deposit amount and currency are invalid" }, 400);
  }

  const { data: deposits, error: prepareError } = await context.adminClient.rpc(
    "prepare_wallet_deposit",
    {
      p_user_id: context.user.id,
      p_amount_minor: body.amountMinor,
      p_currency: body.currency,
      p_idempotency_key: body.idempotencyKey,
    },
  );
  if (prepareError) {
    console.error("Could not prepare wallet deposit", prepareError);
    return jsonResponse({ error: "Could not prepare wallet deposit" }, 409);
  }
  const deposit = Array.isArray(deposits) ? deposits[0] : null;
  if (!deposit || typeof deposit.deposit_id !== "string") {
    console.error("Wallet deposit preparation returned no deposit");
    return jsonResponse({ error: "Could not prepare wallet deposit" }, 500);
  }
  if (deposit.deposit_state === "captured") {
    return jsonResponse({ depositId: deposit.deposit_id, alreadyCaptured: true });
  }
  if (deposit.deposit_state !== "pending") {
    return jsonResponse({ error: "This deposit is no longer active" }, 409);
  }
  if (typeof deposit.checkout_url === "string" && deposit.checkout_url !== "") {
    return jsonResponse({
      depositId: deposit.deposit_id,
      checkoutUrl: deposit.checkout_url,
    });
  }
  if (
    typeof deposit.provider_ref !== "string" ||
    typeof deposit.amount_minor !== "number" ||
    !Number.isSafeInteger(deposit.amount_minor) ||
    typeof deposit.currency !== "string"
  ) {
    console.error("Wallet deposit preparation returned invalid payment details");
    return jsonResponse({ error: "Could not prepare wallet deposit" }, 500);
  }
  const minorUnit = await getEnabledCurrencyMinorUnit(
    context.adminClient,
    deposit.currency,
  );
  if (minorUnit === null) {
    return jsonResponse({ error: "Currency is not enabled for deposits" }, 409);
  }
  const secretKey = Deno.env.get("FLW_SECRET_KEY");
  const redirectUrl = Deno.env.get("MARKETPLACE_PAYMENT_RETURN_URL");
  if (!secretKey || !redirectUrl) {
    console.error("Flutterwave deposit environment is incomplete");
    return jsonResponse({ error: "Deposits are temporarily unavailable" }, 503);
  }
  let callback: URL;
  try {
    callback = new URL(redirectUrl);
  } catch {
    return jsonResponse({ error: "Deposit service is temporarily unavailable" }, 503);
  }
  if (callback.protocol !== "https:") {
    return jsonResponse({ error: "Deposit service is temporarily unavailable" }, 503);
  }
  const { data: authData, error: userError } = await context.adminClient.auth
    .admin.getUserById(context.user.id);
  if (userError || !authData.user?.email) {
    console.error("Could not retrieve wallet deposit customer email", userError);
    return jsonResponse({ error: "Could not prepare wallet deposit" }, 500);
  }

  let response: Response;
  try {
    response = await fetch("https://api.flutterwave.com/v3/payments", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tx_ref: deposit.provider_ref,
        amount: formatMinorAmount(deposit.amount_minor, minorUnit),
        currency: deposit.currency,
        redirect_url: callback.toString(),
        customer: { email: authData.user.email },
        meta: { wallet_deposit_id: deposit.deposit_id },
        customizations: { title: "Elibrary wallet deposit" },
      }),
    });
  } catch (error) {
    console.error("Flutterwave deposit checkout request failed", error);
    return jsonResponse({ error: "Could not start wallet deposit" }, 502);
  }
  const result = parseJsonObject(await response.json().catch(() => null));
  const resultData = parseJsonObject(result?.data);
  const checkoutUrl = typeof resultData?.link === "string"
    ? resultData.link
    : null;
  if (!response.ok || result?.status !== "success" || !checkoutUrl) {
    console.error("Flutterwave rejected deposit checkout", {
      status: response.status,
      providerStatus: result?.status,
    });
    return jsonResponse({ error: "Could not start wallet deposit" }, 502);
  }
  let hostedUrl: URL;
  try {
    hostedUrl = new URL(checkoutUrl);
  } catch {
    return jsonResponse({ error: "Payment provider returned an invalid URL" }, 502);
  }
  if (
    hostedUrl.protocol !== "https:" ||
    hostedUrl.hostname !== "checkout.flutterwave.com"
  ) {
    return jsonResponse({ error: "Payment provider returned an invalid URL" }, 502);
  }
  const { error: attachError } = await context.adminClient.rpc(
    "attach_flutterwave_deposit_checkout",
    { p_deposit_id: deposit.deposit_id, p_checkout_url: hostedUrl.toString() },
  );
  if (attachError) {
    console.error("Could not save Flutterwave deposit checkout URL", attachError);
    return jsonResponse({ error: "Could not save deposit checkout" }, 500);
  }
  return jsonResponse({
    depositId: deposit.deposit_id,
    checkoutUrl: hostedUrl.toString(),
  });
});
