import { corsHeaders } from "../_shared/cors.ts";
import {
  isResponse,
  isUuid,
  jsonResponse,
  parseJsonObject,
  requireMarketplaceUser,
  verifyPrivatePdf,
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

  const { data: role, error: roleError } = await context.adminClient
    .from("user_roles")
    .select("role")
    .eq("user_id", context.user.id)
    .maybeSingle();
  if (roleError) {
    console.error("Could not verify book reviewer role", roleError);
    return jsonResponse({ error: "Could not verify administrator access" }, 500);
  }
  if (role?.role !== "admin") {
    return jsonResponse({ error: "Administrator access required" }, 403);
  }

  let body: Record<string, unknown> | null;
  try {
    body = parseJsonObject(await req.json());
  } catch {
    return jsonResponse({ error: "Invalid request body" }, 400);
  }
  if (
    !body ||
    !isUuid(body.bookId) ||
    (body.decision !== "approve" && body.decision !== "reject")
  ) {
    return jsonResponse({ error: "Review decision is invalid" }, 400);
  }
  const reason = typeof body.reason === "string" ? body.reason.trim() : null;
  if (body.decision === "reject" && (!reason || reason.length > 2000)) {
    return jsonResponse({ error: "A rejection reason is required" }, 400);
  }

  const { data: files, error: fileError } = await context.adminClient.rpc(
    "get_paid_review_file",
    { p_admin_id: context.user.id, p_book_id: body.bookId },
  );
  if (fileError) {
    console.error("Could not load paid book for review", fileError);
    return jsonResponse({ error: "Could not load paid book for review" }, 500);
  }
  const stagingPath = Array.isArray(files) &&
      typeof files[0]?.file_path === "string"
    ? files[0].file_path as string
    : null;
  if (!stagingPath) {
    return jsonResponse({ error: "Book is not awaiting review" }, 409);
  }
  if (!stagingPath.match(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/paid-staging\/[A-Za-z0-9._-]+\.pdf$/i,
  )) {
    console.error("Paid book has an invalid staging object path");
    return jsonResponse({ error: "Book file path is invalid" }, 500);
  }
  const verifiedFile = await verifyPrivatePdf(
    context.adminClient,
    stagingPath,
    50 * 1024 * 1024,
  );
  if (verifiedFile.kind === "error") {
    console.error("Could not validate paid book PDF", verifiedFile.error);
    return jsonResponse({ error: "Could not validate paid book file" }, 500);
  }
  if (verifiedFile.kind !== "ok") {
    return jsonResponse({ error: "Paid book PDF is missing or invalid" }, 422);
  }

  let finalPath: string | null = null;
  if (body.decision === "approve") {
    finalPath = `paid/${body.bookId}/${crypto.randomUUID()}.pdf`;
    const { error: copyError } = await context.adminClient.storage
      .from("book-pdfs")
      .copy(stagingPath, finalPath);
    if (copyError) {
      console.error("Could not promote approved paid PDF", copyError);
      return jsonResponse({ error: "Could not publish paid book file" }, 500);
    }
  }

  const { error: reviewError } = await context.adminClient.rpc(
    "review_paid_book",
    {
      p_admin_id: context.user.id,
      p_book_id: body.bookId,
      p_decision: body.decision,
      p_reason: reason,
      p_final_file_path: finalPath,
    },
  );
  if (reviewError) {
    const { data: bookRows } = await context.adminClient.rpc(
      "get_paid_book_review_record",
      { p_book_id: body.bookId },
    );
    const book = Array.isArray(bookRows) ? bookRows[0] : null;
    if (
      body.decision === "approve" &&
      book?.status === "published" &&
      book.paid_review_state === "approved" &&
      book.file_path === finalPath
    ) {
      return jsonResponse({ bookId: body.bookId, reviewState: "approved" });
    }
    if (finalPath) {
      const { error: cleanupError } = await context.adminClient.storage
        .from("book-pdfs")
        .remove([finalPath]);
      if (cleanupError) {
        console.error("Could not clean failed paid book promotion", cleanupError);
      }
    }
    console.error("Paid book review update failed", reviewError);
    return jsonResponse({ error: "Could not save paid book review" }, 500);
  }

  const { error: cleanupError } = await context.adminClient.storage
    .from("book-pdfs")
    .remove([stagingPath]);
  return jsonResponse({
    bookId: body.bookId,
    reviewState: body.decision === "approve" ? "approved" : "rejected",
    stagingCleanupPending: Boolean(cleanupError),
  });
});
