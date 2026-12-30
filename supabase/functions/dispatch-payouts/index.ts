import { decryptBankDetails } from "../_shared/bankCrypto.ts";
import {
  formatMinorAmount,
  parseProviderAmount,
  sha256Hex,
  toPostgresBytea,
  constantTimeEqual,
} from "../_shared/flutterwave.ts";
import { jsonResponse, parseJsonObject } from "../_shared/marketplace.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function providerState(value: unknown): "accepted" | "processing" | "paid" | "failed" | null {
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
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const url = Deno.env.get("SUPABASE_URL");
  const secretKey = Deno.env.get("FLW_SECRET_KEY");
  const authorization = req.headers.get("Authorization");
  if (
    !serviceKey || !url || !secretKey || !authorization ||
    !constantTimeEqual(authorization, `Bearer ${serviceKey}`)
  ) {
    return jsonResponse({ error: "Service authorization required" }, 401);
  }
  const adminClient = createClient(url, serviceKey, {
    auth: { persistSession: false },
  });
  const { data: jobs, error: claimError } = await adminClient.rpc(
    "claim_payout_dispatch",
    { p_lease_seconds: 180 },
  );
  if (claimError) {
    console.error("Could not claim payout dispatch", claimError);
    return jsonResponse({ error: "Could not claim payout work" }, 503);
  }
  const job = Array.isArray(jobs) ? jobs[0] : null;
  if (!job) return new Response(null, { status: 204 });
  if (
    typeof job.withdrawal_id !== "string" ||
    typeof job.encrypted_account_details !== "string" ||
    typeof job.currency !== "string" ||
    typeof job.amount_minor !== "number" ||
    !Number.isSafeInteger(job.amount_minor) ||
    typeof job.bank_code !== "string"
  ) {
    console.error("Payout dispatch returned invalid protected details");
    return jsonResponse({ error: "Payout work is invalid" }, 500);
  }

  const { data: currencyRows, error: currencyError } = await adminClient.rpc(
    "get_market_currency_info",
    { p_currency: job.currency },
  );
  const currency = Array.isArray(currencyRows) ? currencyRows[0] : null;
  if (
    currencyError || !currency ||
    typeof currency.minor_unit !== "number"
  ) {
    console.error("Could not resolve payout currency", currencyError);
    return jsonResponse({ error: "Payout currency is unavailable" }, 503);
  }

  let bankDetails: Record<string, string>;
  try {
    bankDetails = await decryptBankDetails(job.encrypted_account_details);
  } catch (error) {
    console.error("Could not decrypt payout destination", error);
    return jsonResponse({ error: "Payout destination cannot be processed" }, 503);
  }
  if (
    !/^[0-9]{5,30}$/.test(bankDetails.account_number ?? "") ||
    bankDetails.account_bank !== job.bank_code
  ) {
    console.error("Payout destination failed integrity checks");
    return jsonResponse({ error: "Payout destination is invalid" }, 503);
  }
  const callbackUrl = `${url}/functions/v1/flutterwave-payout-webhook`;
  const reference = `ELW-${job.withdrawal_id}`;
  let createResponse: Response;
  try {
    createResponse = await fetch("https://api.flutterwave.com/v3/transfers", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        account_bank: job.bank_code,
        account_number: bankDetails.account_number,
        amount: formatMinorAmount(job.amount_minor, currency.minor_unit),
        currency: job.currency,
        debit_currency: job.currency,
        narration: "Elibrary wallet withdrawal",
        reference,
        callback_url: callbackUrl,
      }),
      redirect: "error",
    });
  } catch (error) {
    console.error("Flutterwave payout request outcome is unknown", error);
    return jsonResponse({ error: "Payout status is being reconciled" }, 503);
  }
  const createBody = parseJsonObject(await createResponse.json().catch(() => null));
  const transfer = parseJsonObject(createBody?.data);
  const transferId = transfer?.id === undefined ? "" : String(transfer.id);
  if (!createResponse.ok || createBody?.status !== "success" || !transferId) {
    console.error("Flutterwave did not confirm payout creation", {
      status: createResponse.status,
      providerStatus: createBody?.status,
    });
    return jsonResponse({ error: "Payout status is being reconciled" }, 503);
  }
  const transferState = providerState(transfer.status);
  const transferReference = typeof transfer.reference === "string"
    ? transfer.reference
    : reference;
  const transferAmount = parseProviderAmount(
    transfer.amount,
    currency.minor_unit,
  );
  if (
    !transferState || transferReference !== reference ||
    transferAmount !== job.amount_minor ||
    transfer.currency !== job.currency
  ) {
    console.error("Flutterwave payout response did not match request");
    return jsonResponse({ error: "Payout status is being reconciled" }, 503);
  }
  const providerUpdatedAt = typeof transfer.updated_at === "string"
    ? Date.parse(transfer.updated_at)
    : Number.NaN;
  const stateVersion = Number.isSafeInteger(providerUpdatedAt) && providerUpdatedAt > 0
    ? providerUpdatedAt
    : Date.now();

  const { error: attachError } = await adminClient.rpc(
    "attach_payout_provider_transfer",
    {
      p_withdrawal_id: job.withdrawal_id,
      p_provider: "flutterwave",
      p_provider_transfer_ref: transferId,
      p_provider_state: transferState,
      p_provider_state_version: stateVersion,
    },
  );
  if (attachError) {
    console.error("Could not attach Flutterwave transfer to payout", attachError);
    return jsonResponse({ error: "Payout status is being reconciled" }, 503);
  }
  const eventHash = await sha256Hex(
    new TextEncoder().encode(JSON.stringify(transfer)),
  );
  const { data: finalizeResult, error: finalizeError } = await adminClient.rpc(
    "finalize_flutterwave_payout",
    {
      p_provider_event_id: `dispatch:${transferId}:${transferState}`,
      p_event_type: "transfer.created",
      p_provider_transfer_ref: transferId,
      p_provider_reference: transferReference,
      p_provider_state: transferState,
      p_provider_state_version: stateVersion,
      p_amount_minor: job.amount_minor,
      p_currency: job.currency,
      p_payload_sha256: toPostgresBytea(eventHash),
    },
  );
  if (finalizeError) {
    console.error("Could not finalize Flutterwave payout response", finalizeError);
    return jsonResponse({ error: "Payout status is being reconciled" }, 503);
  }
  return jsonResponse({ withdrawalId: job.withdrawal_id, state: finalizeResult });
});
