import { corsHeaders } from "../_shared/cors.ts";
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
    !body || !isUuid(body.destinationId) || !isUuid(body.idempotencyKey) ||
    typeof body.amountMinor !== "number" ||
    !Number.isSafeInteger(body.amountMinor) || body.amountMinor <= 0
  ) {
    return jsonResponse({ error: "Withdrawal details are invalid" }, 400);
  }

  const { data: withdrawalId, error } = await context.adminClient.rpc(
    "request_withdrawal",
    {
      p_user_id: context.user.id,
      p_destination_id: body.destinationId,
      p_amount_minor: body.amountMinor,
      p_idempotency_key: body.idempotencyKey,
    },
  );
  if (error) {
    if (error.message.includes("Insufficient available funds")) {
      return jsonResponse({ error: "Available wallet balance is not enough" }, 409);
    }
    console.error("Could not request withdrawal", error);
    return jsonResponse({ error: "Could not request withdrawal" }, 409);
  }
  if (!isUuid(withdrawalId)) {
    console.error("Withdrawal request returned an invalid identifier");
    return jsonResponse({ error: "Could not confirm withdrawal request" }, 500);
  }
  return jsonResponse({ withdrawalId, state: "requested" }, 201);
});
