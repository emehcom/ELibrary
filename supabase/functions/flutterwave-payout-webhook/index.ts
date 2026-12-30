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

function providerState(
  value: unknown,
): "accepted" | "processing" | "paid" | "failed" | null {
  if (typeof value !== "string") return null;
  switch (value.toUpperCase()) {
    case "NEW":
    case "PENDING":
      return "accepted";
    case "PROCESSING":
    case "IN_PROGRESS":
      return "processing";
    case "SUCCESSFUL":
    case "COMPLETED":
      return "paid";
    case "FAILED":
    case "REVERSED":
    case "CANCELLED":
      return "failed";
    default:
      return null;
  }
}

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
  if (rawBody.byteLength === 0 || rawBody.byteLength > 1024 * 1024) {
    return jsonResponse({ error: "Invalid webhook payload" }, 400);
  }
  let payload: Record<string, unknown> | null;
  try {
    payload = parseJsonObject(JSON.parse(new TextDecoder().decode(rawBody)));
  } catch {
    return jsonResponse({ error: "Invalid webhook payload" }, 400);
  }
  const eventData = parseJsonObject(payload?.data);
  const transferId = eventData?.id === undefined ? "" : String(eventData.id);
  const eventStatus = typeof eventData?.status === "string"
    ? eventData.status.toLowerCase()
    : "";
  if (!eventData || !/^[0-9]+$/.test(transferId) || !eventStatus) {
    return jsonResponse({ error: "Payout event details are incomplete" }, 400);
  }

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const secretKey = Deno.env.get("FLW_SECRET_KEY");
  if (!url || !serviceKey || !secretKey) {
    console.error("Flutterwave payout webhook environment is incomplete");
    return jsonResponse({ error: "Payout webhook service is unavailable" }, 503);
  }
  const adminClient = createClient(url, serviceKey, {
    auth: { persistSession: false },
  });
  let verificationResponse: Response;
  try {
    verificationResponse = await fetch(
      `https://api.flutterwave.com/v3/transfers/${encodeURIComponent(transferId)}`,
      {
        headers: {
          Authorization: `Bearer ${secretKey}`,
          Accept: "application/json",
        },
        redirect: "error",
      },
    );
  } catch (error) {
    console.error("Flutterwave payout verification request failed", error);
    return jsonResponse({ error: "Could not verify payout" }, 503);
  }
  let verification: Record<string, unknown> | null;
  try {
    verification = parseJsonObject(await verificationResponse.json());
  } catch {
    return jsonResponse({ error: "Payout provider verification failed" }, 503);
  }
  const transfer = parseJsonObject(verification?.data);
  if (!verificationResponse.ok || verification?.status !== "success" || !transfer) {
    console.error("Could not verify Flutterwave transfer", {
      status: verificationResponse.status,
    });
    return jsonResponse({ error: "Payout provider verification failed" }, 503);
  }
  const verifiedId = String(transfer.id ?? "");
  const reference = typeof transfer.reference === "string"
    ? transfer.reference
    : "";
  const currencyCode = typeof transfer.currency === "string"
    ? transfer.currency
    : "";
  const normalizedState = providerState(transfer.status);
  if (verifiedId !== transferId || !reference.startsWith("ELW-") || !normalizedState) {
    return jsonResponse({ error: "Verified payout details do not match" }, 400);
  }
  const { data: currencyRows, error: currencyError } = await adminClient.rpc(
    "get_market_currency_info",
    { p_currency: currencyCode },
  );
  const currency = Array.isArray(currencyRows) ? currencyRows[0] : null;
  if (
    currencyError || !currency ||
    typeof currency.minor_unit !== "number"
  ) {
    console.error("Could not resolve payout currency", currencyError);
    return jsonResponse({ error: "Could not verify payout currency" }, 503);
  }
  const amountMinor = parseProviderAmount(transfer.amount, currency.minor_unit);
  if (amountMinor === null) {
    return jsonResponse({ error: "Verified payout amount is invalid" }, 400);
  }
  const eventName = typeof payload?.event === "string"
    ? payload.event
    : eventStatus;
  const providerUpdatedAt = typeof transfer.updated_at === "string"
    ? Date.parse(transfer.updated_at)
    : Number.NaN;
  const stateVersion = Number.isSafeInteger(providerUpdatedAt) && providerUpdatedAt > 0
    ? providerUpdatedAt
    : Date.now();
  const payloadHash = await sha256Hex(rawBody);
  const { data: result, error: finalizeError } = await adminClient.rpc(
    "finalize_flutterwave_payout",
    {
      p_provider_event_id: `${transferId}:${eventStatus}`,
      p_event_type: eventName,
      p_provider_transfer_ref: transferId,
      p_provider_reference: reference,
      p_provider_state: normalizedState,
      p_provider_state_version: stateVersion,
      p_amount_minor: amountMinor,
      p_currency: currencyCode,
      p_payload_sha256: toPostgresBytea(payloadHash),
    },
  );
  if (finalizeError) {
    console.error("Could not finalize verified payout", finalizeError);
    return jsonResponse({ error: "Could not record payout status" }, 503);
  }
  return jsonResponse({ received: true, result });
});
