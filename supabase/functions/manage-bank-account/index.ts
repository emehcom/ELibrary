import { corsHeaders } from "../_shared/cors.ts";
import { encryptBankDetails } from "../_shared/bankCrypto.ts";
import { getEnabledCurrencyMinorUnit } from "../_shared/flutterwave.ts";
import {
  isResponse,
  jsonResponse,
  parseJsonObject,
  requireMarketplaceUser,
} from "../_shared/marketplace.ts";

async function flutterwaveRequest(
  secretKey: string,
  path: string,
  method: "GET" | "POST" | "DELETE",
  body?: Record<string, unknown>,
): Promise<{ response: Response; data: Record<string, unknown> | null }> {
  const response = await fetch(`https://api.flutterwave.com/v3${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "error",
  });
  const data = parseJsonObject(await response.json().catch(() => null));
  return { response, data };
}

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
  if (!body || (body.action !== "banks" && body.action !== "add")) {
    return jsonResponse({ error: "Bank account action is invalid" }, 400);
  }
  const secretKey = Deno.env.get("FLW_SECRET_KEY");
  if (!secretKey) {
    console.error("Flutterwave bank account environment is incomplete");
    return jsonResponse({ error: "Bank accounts are temporarily unavailable" }, 503);
  }

  if (body.action === "banks") {
    const country = typeof body.country === "string" ? body.country : "";
    if (!/^[A-Z]{2}$/.test(country)) {
      return jsonResponse({ error: "Select a valid bank country" }, 400);
    }
    let result: Awaited<ReturnType<typeof flutterwaveRequest>>;
    try {
      result = await flutterwaveRequest(secretKey, `/banks/${country}`, "GET");
    } catch (error) {
      console.error("Could not retrieve Flutterwave bank list", error);
      return jsonResponse({ error: "Could not load banks" }, 502);
    }
    const bankRows = Array.isArray(result.data?.data)
      ? result.data.data
      : [];
    if (!result.response.ok || result.data?.status !== "success") {
      console.error("Flutterwave rejected bank list request", {
        status: result.response.status,
      });
      return jsonResponse({ error: "Could not load banks" }, 502);
    }
    return jsonResponse({
      banks: bankRows.flatMap((entry) => {
        const bank = parseJsonObject(entry);
        const code = bank?.code === undefined ? "" : String(bank.code);
        const name = typeof bank?.name === "string" ? bank.name : "";
        return code && name ? [{ code, name }] : [];
      }),
    });
  }

  const country = typeof body.country === "string" ? body.country : "";
  const bankCode = typeof body.bankCode === "string" ? body.bankCode : "";
  const bankName = typeof body.bankName === "string" ? body.bankName.trim() : "";
  const currency = typeof body.currency === "string" ? body.currency : "";
  const accountNumber = typeof body.accountNumber === "string"
    ? body.accountNumber.trim()
    : "";
  if (
    !/^[A-Z]{2}$/.test(country) || !bankCode || bankCode.length > 32 ||
    !bankName || bankName.length > 120 || !/^[A-Z]{3}$/.test(currency) ||
    !/^[0-9]{5,30}$/.test(accountNumber)
  ) {
    return jsonResponse({ error: "Bank account details are invalid" }, 400);
  }
  const minorUnit = await getEnabledCurrencyMinorUnit(
    context.adminClient,
    currency,
  );
  if (minorUnit === null) {
    return jsonResponse({ error: "Currency is not enabled for payouts" }, 409);
  }

  let resolvedResult: Awaited<ReturnType<typeof flutterwaveRequest>>;
  try {
    resolvedResult = await flutterwaveRequest(
      secretKey,
      "/accounts/resolve",
      "POST",
      { account_bank: bankCode, account_number: accountNumber },
    );
  } catch (error) {
    console.error("Flutterwave account verification request failed", error);
    return jsonResponse({ error: "Could not verify bank account" }, 502);
  }
  const resolved = parseJsonObject(resolvedResult.data?.data);
  const resolvedName = typeof resolved?.account_name === "string"
    ? resolved.account_name.trim()
    : "";
  const resolvedNumber = typeof resolved?.account_number === "string"
    ? resolved.account_number
    : "";
  if (
    !resolvedResult.response.ok ||
    resolvedResult.data?.status !== "success" ||
    !resolvedName || (resolvedNumber && resolvedNumber !== accountNumber)
  ) {
    return jsonResponse({ error: "Bank account could not be verified" }, 422);
  }

  let beneficiaryResult: Awaited<ReturnType<typeof flutterwaveRequest>>;
  try {
    beneficiaryResult = await flutterwaveRequest(
      secretKey,
      "/beneficiaries",
      "POST",
      {
        account_bank: bankCode,
        account_number: accountNumber,
        beneficiary_name: resolvedName,
        currency,
        bank_name: bankName,
      },
    );
  } catch (error) {
    console.error("Flutterwave beneficiary creation failed", error);
    return jsonResponse({ error: "Could not save bank account" }, 502);
  }
  const beneficiary = parseJsonObject(beneficiaryResult.data?.data);
  const providerDestinationRef = beneficiary?.id === undefined
    ? ""
    : String(beneficiary.id);
  if (
    !beneficiaryResult.response.ok ||
    beneficiaryResult.data?.status !== "success" ||
    !providerDestinationRef
  ) {
    console.error("Flutterwave rejected beneficiary creation", {
      status: beneficiaryResult.response.status,
    });
    return jsonResponse({ error: "Could not save bank account" }, 502);
  }

  let encryptedDetails: string;
  try {
    encryptedDetails = await encryptBankDetails({
      account_bank: bankCode,
      account_number: accountNumber,
    });
  } catch (error) {
    console.error("Could not encrypt payout destination", error);
    try {
      await flutterwaveRequest(
        secretKey,
        `/beneficiaries/${encodeURIComponent(providerDestinationRef)}`,
        "DELETE",
      );
    } catch (cleanupError) {
      console.error("Could not remove unpersisted Flutterwave beneficiary", cleanupError);
    }
    return jsonResponse({ error: "Could not securely save bank account" }, 503);
  }

  const maskedLabel = `**** ${accountNumber.slice(-4)}`;
  const { data: destinationId, error: addError } = await context.adminClient.rpc(
    "add_payout_destination",
    {
      p_user_id: context.user.id,
      p_provider: "flutterwave",
      p_provider_destination_ref: providerDestinationRef,
      p_currency: currency,
      p_bank_country: country,
      p_bank_code: bankCode,
      p_bank_name: bankName,
      p_encrypted_account_details: encryptedDetails,
      p_masked_label: maskedLabel,
      p_account_name: resolvedName,
    },
  );
  if (addError || typeof destinationId !== "string") {
    console.error("Could not persist payout destination", addError);
    try {
      await flutterwaveRequest(
        secretKey,
        `/beneficiaries/${encodeURIComponent(providerDestinationRef)}`,
        "DELETE",
      );
    } catch (cleanupError) {
      console.error("Could not remove unpersisted Flutterwave beneficiary", cleanupError);
    }
    return jsonResponse({ error: "Could not save bank account" }, 500);
  }
  const { error: verifyError } = await context.adminClient.rpc(
    "set_payout_destination_verified",
    {
      p_destination_id: destinationId,
      p_provider_destination_ref: providerDestinationRef,
      p_verified: true,
    },
  );
  if (verifyError) {
    console.error("Could not mark verified payout destination", verifyError);
    return jsonResponse({
      error: "Bank account was saved but could not be marked verified. Contact support.",
    }, 500);
  }
  return jsonResponse({
    destination: {
      id: destinationId,
      currency,
      bank_country: country,
      masked_label: maskedLabel,
      account_name: resolvedName,
      verification_state: "verified",
    },
  }, 201);
});
