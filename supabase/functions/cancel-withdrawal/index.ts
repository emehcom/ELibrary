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
  if (!body || !isUuid(body.withdrawalId)) {
    return jsonResponse({ error: "Withdrawal ID is required" }, 400);
  }
  const { error } = await context.adminClient.rpc("cancel_withdrawal", {
    p_user_id: context.user.id,
    p_withdrawal_id: body.withdrawalId,
  });
  if (error) {
    console.error("Could not cancel withdrawal", error);
    return jsonResponse({ error: "Withdrawal can no longer be cancelled" }, 409);
  }
  return jsonResponse({ withdrawalId: body.withdrawalId, state: "cancelled" });
});
