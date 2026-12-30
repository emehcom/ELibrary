import { createClient, type SupabaseClient, type User } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "./cors.ts";

export interface MarketplaceContext {
  user: User;
  userClient: SupabaseClient;
  adminClient: SupabaseClient;
}

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: HeadersInit = {},
): Response {
  return Response.json(body, {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

export async function requireMarketplaceUser(
  req: Request,
  allowInactive = false,
): Promise<MarketplaceContext | Response> {
  const authorization = req.headers.get("Authorization");
  if (!authorization) return jsonResponse({ error: "Sign in required" }, 401);

  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anonKey || !serviceKey) {
    console.error("Marketplace Supabase environment is incomplete");
    return jsonResponse({ error: "Marketplace service is unavailable" }, 500);
  }

  const userClient = createClient(url, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false },
  });
  const adminClient = createClient(url, serviceKey, {
    auth: { persistSession: false },
  });
  const { data: authData, error: authError } = await userClient.auth.getUser();
  if (authError || !authData.user) {
    return jsonResponse({ error: "Invalid session" }, 401);
  }

  const { data: profile, error: profileError } = await adminClient
    .from("profiles")
    .select("status")
    .eq("id", authData.user.id)
    .maybeSingle();
  if (profileError) {
    console.error("Could not verify marketplace profile", profileError);
    return jsonResponse({ error: "Could not verify account status" }, 500);
  }
  if (!profile || (!allowInactive && profile.status !== "active")) {
    return jsonResponse({ error: "Account is inactive" }, 403);
  }
  return { user: authData.user, userClient, adminClient };
}

export function isResponse(
  value: MarketplaceContext | Response,
): value is Response {
  return value instanceof Response;
}

export function parseJsonObject(
  value: unknown,
): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value);
}

export async function verifyPrivatePdf(
  adminClient: SupabaseClient,
  path: string,
  maxBytes: number,
): Promise<
  | { kind: "ok"; size: number }
  | { kind: "missing" }
  | { kind: "error"; error: unknown }
> {
  const separator = path.lastIndexOf("/");
  const folder = separator < 0 ? "" : path.slice(0, separator);
  const filename = path.slice(separator + 1);
  const { data, error } = await adminClient.storage
    .from("book-pdfs")
    .list(folder, { limit: 100, search: filename });
  if (error) return { kind: "error", error };
  const file = data?.find((entry) => entry.name === filename);
  const metadata = parseJsonObject(file?.metadata);
  const size = Number(metadata?.size);
  if (
    metadata?.mimetype !== "application/pdf" ||
    !Number.isSafeInteger(size) || size <= 0 || size > maxBytes
  ) {
    return { kind: "missing" };
  }
  return { kind: "ok", size };
}
