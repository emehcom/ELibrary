import { corsHeaders } from "../_shared/cors.ts";
import {
  parseProviderAmount,
  sha256Hex,
  toPostgresBytea,
  verifyFlutterwaveWebhook,
} from "../_shared/flutterwave.ts";
import {
  jsonResponse,
  parseJsonObject,
} from "../_shared/marketplace.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const maxWebhookBytes = 1024 * 1024;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  if (!verifyFlutterwaveWebhook(req)) {
    return jsonResponse({ error: "Invalid webhook signature" }, 401);
  }

  const rawBody = new Uint8Array(await req.arrayBuffer());
  if (rawBody.byteLength === 0 || rawBody.byteLength > maxWebhookBytes) {
    return jsonResponse({ error: "Invalid webhook payload" }, 400);
  }
  let payload: Record<string, unknown> | null;
  try {
    payload = parseJsonObject(JSON.parse(new TextDecoder().decode(rawBody)));
  } catch {
    return jsonResponse({ error: "Invalid webhook payload" }, 400);
  }
  const data = parseJsonObject(payload?.data);
  const providerTransactionId = data?.id === undefined
    ? ""
    : String(data.id);
  const callbackStatus = typeof data?.status === "string"
    ? data.status.toLowerCase()
    : "";
  const reference = typeof data?.tx_ref === "string" ? data.tx_ref : "";
  const eventType = typeof payload?.event === "string"
    ? payload.event
    : callbackStatus || "transaction";
  if (
    !data || !/^[0-9]+$/.test(providerTransactionId) ||
    !reference || !callbackStatus
  ) {
    return jsonResponse({ error: "Webhook transaction details are incomplete" }, 400);
  }

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const secretKey = Deno.env.get("FLW_SECRET_KEY");
  if (!url || !serviceKey || !secretKey) {
    console.error("Flutterwave webhook environment is incomplete");
    return jsonResponse({ error: "Webhook service is unavailable" }, 503);
  }
  const adminClient = createClient(url, serviceKey, {
    auth: { persistSession: false },
  });
  const { data: currencyRows, error: currencyError } = await adminClient.rpc(
    "get_market_currency_info",
    { p_currency: typeof data.currency === "string" ? data.currency : "" },
  );
  if (currencyError) {
    console.error("Could not retrieve payment currency metadata", currencyError);
    return jsonResponse({ error: "Could not verify payment" }, 503);
  }
  const currencyRow = Array.isArray(currencyRows) ? currencyRows[0] : null;
  if (
    !currencyRow || typeof currencyRow.code !== "string" ||
    typeof currencyRow.minor_unit !== "number"
  ) {
    return jsonResponse({ error: "Unsupported payment currency" }, 400);
  }

  let verificationResponse: Response;
  try {
    verificationResponse = await fetch(
      `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(providerTransactionId)}/verify`,
      {
        headers: {
          Authorization: `Bearer ${secretKey}`,
          Accept: "application/json",
        },
        redirect: "error",
      },
    );
  } catch (error) {
    console.error("Flutterwave transaction verification request failed", error);
    return jsonResponse({ error: "Could not verify payment" }, 503);
  }
  let verificationBody: Record<string, unknown> | null;
  try {
    verificationBody = parseJsonObject(await verificationResponse.json());
  } catch {
    return jsonResponse({ error: "Payment provider verification failed" }, 503);
  }
  const verified = parseJsonObject(verificationBody?.data);
  if (!verificationResponse.ok || verificationBody?.status !== "success" || !verified) {
    console.error("Flutterwave transaction could not be verified", {
      status: verificationResponse.status,
    });
    return jsonResponse({ error: "Payment provider verification failed" }, 503);
  }
  const verifiedId = String(verified.id ?? "");
  const verifiedCurrency = typeof verified.currency === "string"
    ? verified.currency
    : "";
  const verifiedReference = typeof verified.tx_ref === "string"
    ? verified.tx_ref
    : "";
  const verifiedStatus = typeof verified.status === "string"
    ? verified.status.toLowerCase()
    : "";
  const amountMinor = parseProviderAmount(
    verified.amount,
    currencyRow.minor_unit,
  );
  if (
    verifiedId !== providerTransactionId ||
    verifiedReference !== reference ||
    verifiedCurrency !== currencyRow.code ||
    amountMinor === null
  ) {
    console.error("Flutterwave verified payment fields do not match webhook");
    return jsonResponse({ error: "Verified payment details do not match" }, 400);
  }
  let normalizedStatus: string;
  if (verifiedStatus === "successful") {
    normalizedStatus = "successful";
  } else if (verifiedStatus === "failed") {
    normalizedStatus = "failed";
  } else if (
    verifiedStatus === "pending" || verifiedStatus === "processing" ||
    verifiedStatus === "initiated"
  ) {
    normalizedStatus = "pending";
  } else {
    console.error("Flutterwave returned an unrecognized transaction status");
    return jsonResponse({ error: "Payment status is not supported" }, 503);
  }

  const payloadHash = await sha256Hex(rawBody);
  const { data: result, error: finalizeError } = await adminClient.rpc(
    "finalize_flutterwave_payment",
    {
      p_provider_event_id: `${providerTransactionId}:${callbackStatus}`,
      p_event_type: eventType,
      p_payload_sha256: toPostgresBytea(payloadHash),
      p_provider_transaction_id: providerTransactionId,
      p_provider_status: normalizedStatus,
      p_provider_reference: verifiedReference,
      p_amount_minor: amountMinor,
      p_currency: verifiedCurrency,
      p_payment_method: typeof verified.payment_type === "string"
        ? verified.payment_type
        : null,
    },
  );
  if (finalizeError) {
    console.error("Could not finalize verified payment", finalizeError);
    return jsonResponse({ error: "Could not record payment" }, 503);
  }
  if (result === "mismatch" || result === "unknown") {
    console.error("Verified Flutterwave transaction was not matched to an order");
  }
  return jsonResponse({ received: true, result });
});
