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
  if (!body || !isUuid(body.bookId) || !isUuid(body.idempotencyKey)) {
    return jsonResponse({ error: "Book and idempotency key are required" }, 400);
  }

  const { data: orderId, error } = await context.adminClient.rpc(
    "prepare_wallet_order",
    {
      p_buyer_user_id: context.user.id,
      p_book_id: body.bookId,
      p_idempotency_key: body.idempotencyKey,
    },
  );
  if (error) {
    if (error.message.includes("Insufficient wallet funds")) {
      return jsonResponse({ error: "Wallet balance is not enough for this purchase" }, 409);
    }
    if (error.message.includes("already owned")) {
      return jsonResponse({ error: "You already own this book" }, 409);
    }
    console.error("Wallet book purchase failed", error);
    return jsonResponse({ error: "Could not complete wallet purchase" }, 409);
  }
  if (!isUuid(orderId)) {
    console.error("Wallet purchase returned an invalid order identifier");
    return jsonResponse({ error: "Could not confirm wallet purchase" }, 500);
  }
  return jsonResponse({ orderId });
});
