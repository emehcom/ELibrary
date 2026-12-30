import { corsHeaders } from "../_shared/cors.ts";
import {
  type MarketplaceContext,
  isResponse,
  isUuid,
  jsonResponse,
  requireMarketplaceUser,
} from "../_shared/marketplace.ts";

function safeFilename(title: string): string {
  const cleaned = title.replace(/[\\/:*?"<>|\r\n]/g, "_").trim();
  return `${cleaned || "book"}.pdf`;
}

function resultHeaders(
  action: string,
  title: string,
  source: Headers,
): Headers {
  const headers = new Headers(corsHeaders);
  headers.set("Cache-Control", "private, no-store, max-age=0");
  headers.set("Pragma", "no-cache");
  headers.set("Content-Type", "application/pdf");
  headers.set(
    "Content-Disposition",
    `${action === "download" ? "attachment" : "inline"}; filename="${safeFilename(title)}"`,
  );
  for (const name of ["accept-ranges", "content-length", "content-range", "etag"]) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

async function completeAccessLog(
  adminClient: MarketplaceContext["adminClient"],
  logId: string,
  status: number,
): Promise<void> {
  const { error } = await adminClient.rpc("record_pdf_access_result", {
    p_access_log_id: logId,
    p_response_status: status,
  });
  if (error) console.error("Could not complete PDF access log", error);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  const context = await requireMarketplaceUser(req);
  if (isResponse(context)) return context;

  const params = new URL(req.url).searchParams;
  const bookId = params.get("bookId");
  const action = params.get("action") ?? "read";
  if (!isUuid(bookId) || (action !== "read" && action !== "download")) {
    return jsonResponse({ error: "Book and action are required" }, 400);
  }

  const { data: bookRows, error: bookError } = await context.adminClient.rpc(
    "get_book_gateway_record",
    { p_user_id: context.user.id, p_book_id: bookId },
  );
  if (bookError) {
    console.error("Could not retrieve PDF metadata", bookError);
    return jsonResponse({ error: "Could not verify book access" }, 500);
  }
  const book = Array.isArray(bookRows) ? bookRows[0] : null;
  if (!book) return jsonResponse({ error: "Book is unavailable" }, 404);
  if (!book.access_allowed) {
    return jsonResponse({ error: "Purchase required" }, 403);
  }
  if (
    (action === "read" && !book.allow_reading) ||
    (action === "download" && !book.allow_download)
  ) {
    return jsonResponse({ error: "This book action is not enabled" }, 403);
  }

  const { data: accessRows, error: accessError } = await context.adminClient.rpc(
    "record_pdf_access_attempt",
    {
      p_user_id: context.user.id,
      p_book_id: book.id,
      p_action: action,
      p_request_method: req.method,
      p_requested_range: Boolean(req.headers.get("Range")),
    },
  );
  if (accessError) {
    console.error("Could not rate-limit PDF access", accessError);
    return jsonResponse({ error: "PDF service is temporarily unavailable" }, 503);
  }
  const accessLog = Array.isArray(accessRows) ? accessRows[0] : accessRows;
  const accessLogId = typeof accessLog?.access_log_id === "string"
    ? accessLog.access_log_id
    : null;
  if (!accessLogId || typeof accessLog.allowed !== "boolean") {
    console.error("PDF access limiter returned an invalid response");
    return jsonResponse({ error: "PDF service is temporarily unavailable" }, 503);
  }
  if (!accessLog.allowed) {
    await completeAccessLog(context.adminClient, accessLogId, 429);
    return jsonResponse(
      { error: "Too many PDF requests. Try again shortly." },
      429,
      { "Retry-After": "60" },
    );
  }

  if (
    book.publishing_type === "paid" &&
    !book.file_path.startsWith(`paid/${book.id}/`)
  ) {
    console.error("Paid book file is not in its protected storage prefix");
    await completeAccessLog(context.adminClient, accessLogId, 500);
    return jsonResponse({ error: "Book file is unavailable" }, 500);
  }

  if (book.file_path.includes("..") || book.file_path.startsWith("/")) {
    console.error("Book metadata contains an invalid storage path");
    await completeAccessLog(context.adminClient, accessLogId, 500);
    return jsonResponse({ error: "Book file is unavailable" }, 500);
  }
  if (params.get("format") === "metadata") {
    await completeAccessLog(context.adminClient, accessLogId, 200);
    return jsonResponse({
      book: {
        id: book.id,
        title: book.title,
        author: book.author,
        description: book.description,
        category: book.category,
        page_count: book.page_count,
        cover_url: book.cover_url,
        file_size: book.file_size,
        allow_reading: book.allow_reading,
        allow_download: book.allow_download,
        publishing_type: book.publishing_type,
        price_minor: book.price_minor,
        currency: book.currency,
        status: book.status,
        created_at: book.created_at,
      },
    });
  }
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    console.error("PDF gateway environment is incomplete");
    await completeAccessLog(context.adminClient, accessLogId, 500);
    return jsonResponse({ error: "PDF service is temporarily unavailable" }, 500);
  }
  const encodedPath = book.file_path.split("/").map(encodeURIComponent).join("/");
  const storageUrl =
    `${supabaseUrl}/storage/v1/object/authenticated/book-pdfs/${encodedPath}`;
  const upstreamHeaders = new Headers({
    Authorization: `Bearer ${serviceKey}`,
    apikey: serviceKey,
  });
  for (const name of ["Range", "If-Range"]) {
    const value = req.headers.get(name);
    if (value) upstreamHeaders.set(name, value);
  }

  let upstream: Response;
  try {
    upstream = await fetch(storageUrl, {
      method: req.method,
      headers: upstreamHeaders,
      redirect: "error",
    });
  } catch (error) {
    console.error("PDF storage request failed", error);
    await completeAccessLog(context.adminClient, accessLogId, 502);
    return jsonResponse({ error: "Could not retrieve book file" }, 502);
  }

  await completeAccessLog(context.adminClient, accessLogId, upstream.status);
  const headers = resultHeaders(action, book.title, upstream.headers);
  if (upstream.status === 416) {
    return new Response(req.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      headers,
    });
  }
  if (!upstream.ok) {
    if (upstream.status === 404) {
      return jsonResponse({ error: "Book file is unavailable" }, 404);
    }
    console.error("PDF storage returned a non-success response", upstream.status);
    return jsonResponse({ error: "Could not retrieve book file" }, 502);
  }

  return new Response(req.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
});
