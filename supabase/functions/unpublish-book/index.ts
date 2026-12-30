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
  if (!body || !isUuid(body.bookId)) {
    return jsonResponse({ error: "Book ID is required" }, 400);
  }
  const { error } = await context.adminClient.rpc("unpublish_book", {
    p_actor_id: context.user.id,
    p_book_id: body.bookId,
    p_reason: "owner_removed",
  });
  if (error) {
    console.error("Could not unpublish book", error);
    return jsonResponse({ error: "Could not remove this book listing" }, 409);
  }
  return jsonResponse({ bookId: body.bookId, status: "removed" });
});
