import { corsHeaders } from "../_shared/cors.ts";
import {
  isResponse,
  isUuid,
  jsonResponse,
  parseJsonObject,
  requireMarketplaceUser,
  verifyPrivatePdf,
} from "../_shared/marketplace.ts";

const maxPdfBytes = 50 * 1024 * 1024;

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
  if (!body) return jsonResponse({ error: "Invalid request body" }, 400);

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const author = typeof body.author === "string" ? body.author.trim() : "";
  const filePath = typeof body.filePath === "string" ? body.filePath : "";
  const fileMatch = filePath.match(
    new RegExp(
      `^${context.user.id}/paid-staging/([A-Za-z0-9._-]+\\.pdf)$`,
      "i",
    ),
  );
  const pageCount = body.pageCount;
  const priceMinor = body.priceMinor;
  const currency = typeof body.currency === "string" ? body.currency : "";
  const rightsVersion = typeof body.rightsDeclarationVersion === "string"
    ? body.rightsDeclarationVersion.trim()
    : "";
  if (
    title.length < 1 || title.length > 180 ||
    author.length < 1 || author.length > 160 ||
    !fileMatch || filePath.includes("..") ||
    typeof pageCount !== "number" || !Number.isSafeInteger(pageCount) ||
    pageCount < 1 || pageCount > 100000 ||
    typeof priceMinor !== "number" || !Number.isSafeInteger(priceMinor) ||
    priceMinor <= 0 || priceMinor > Number.MAX_SAFE_INTEGER ||
    !/^[A-Z]{3}$/.test(currency) ||
    !rightsVersion || rightsVersion.length > 32 ||
    body.rightsConfirmed !== true ||
    typeof body.allowReading !== "boolean" ||
    typeof body.allowDownload !== "boolean" ||
    (!body.allowReading && !body.allowDownload)
  ) {
    return jsonResponse({ error: "Paid publishing details are invalid" }, 400);
  }

  const verifiedFile = await verifyPrivatePdf(
    context.adminClient,
    filePath,
    maxPdfBytes,
  );
  if (verifiedFile.kind === "error") {
    console.error("Could not verify paid PDF upload", verifiedFile.error);
    return jsonResponse({ error: "Could not verify uploaded PDF" }, 500);
  }
  if (verifiedFile.kind !== "ok") {
    return jsonResponse({ error: "Upload a valid PDF under 50 MB" }, 400);
  }
  const coverUrl = typeof body.coverUrl === "string" ? body.coverUrl : null;
  if (coverUrl && (!coverUrl.startsWith("https://") || coverUrl.length > 2048)) {
    return jsonResponse({ error: "Cover image URL is invalid" }, 400);
  }

  const { data: bookId, error } = await context.adminClient.rpc(
    "submit_paid_book",
    {
      p_user_id: context.user.id,
      p_title: title,
      p_author: author,
      p_description: typeof body.description === "string"
        ? body.description.slice(0, 10000)
        : null,
      p_category: typeof body.category === "string"
        ? body.category.slice(0, 120)
        : null,
      p_page_count: pageCount,
      p_cover_url: coverUrl,
      p_staging_file_path: filePath,
      p_file_size: verifiedFile.size,
      p_allow_reading: body.allowReading,
      p_allow_download: body.allowDownload,
      p_price_minor: priceMinor,
      p_currency: currency,
      p_rights_declaration_version: rightsVersion,
    },
  );
  if (error) {
    console.error("Paid book submission failed", error);
    return jsonResponse({ error: "Could not submit paid book for review" }, 500);
  }
  if (!isUuid(bookId)) {
    console.error("Paid book submission returned an invalid identifier");
    return jsonResponse({ error: "Could not confirm book submission" }, 500);
  }
  return jsonResponse({ bookId, reviewState: "pending_review" }, 201);
});
