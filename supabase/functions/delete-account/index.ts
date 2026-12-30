import { corsHeaders } from "../_shared/cors.ts";
import {
  isResponse,
  jsonResponse,
  requireMarketplaceUser,
} from "../_shared/marketplace.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  const context = await requireMarketplaceUser(req, true);
  if (isResponse(context)) return context;

  const userId = context.user.id;
  const { error: closeError } = await context.adminClient.rpc(
    "close_marketplace_account",
    { p_user_id: userId },
  );
  if (closeError) {
    console.error("Could not close marketplace account", closeError);
    return jsonResponse({
      error: "Account closure could not be completed. No files were removed.",
    }, 500);
  }

  const { data: books, error: booksError } = await context.adminClient.rpc(
    "get_account_closure_books",
    { p_user_id: userId },
  );
  if (booksError) {
    console.error("Could not enumerate account books", booksError);
    return jsonResponse({
      error: "Account was closed, but file cleanup could not be completed. Retry account closure.",
    }, 500);
  }
  const freePdfPaths = (books ?? [])
    .filter((book) =>
      book.publishing_type === "free" &&
      typeof book.file_path === "string" &&
      book.file_path.startsWith(`${userId}/`) &&
      !book.file_path.includes("..")
    )
    .map((book) => book.file_path);
  const { data: stagingObjects, error: stagingListError } = await context.adminClient
    .storage
    .from("book-pdfs")
    .list(`${userId}/paid-staging`, { limit: 1000 });
  if (stagingListError) {
    console.error("Could not enumerate paid staging files", stagingListError);
    return jsonResponse({
      error: "Account was closed, but file cleanup could not be completed. Retry account closure.",
    }, 500);
  }
  const paidStagingPaths = (stagingObjects ?? [])
    .filter((entry) => entry.id && entry.name.endsWith(".pdf"))
    .map((entry) => `${userId}/paid-staging/${entry.name}`);

  const coverPaths = (books ?? [])
    .filter((book) => book.publishing_type === "free")
    .flatMap((book) => {
      const expectedPath = `${userId}/${book.id}.jpg`;
      const expectedUrl = context.adminClient.storage
        .from("book-covers")
        .getPublicUrl(expectedPath).data.publicUrl;
      return book.cover_url === expectedUrl ? [expectedPath] : [];
    });

  const pdfPaths = [...new Set([...freePdfPaths, ...paidStagingPaths])];
  if (pdfPaths.length) {
    const { error: removeError } = await context.adminClient.storage
      .from("book-pdfs")
      .remove(pdfPaths);
    if (removeError) {
      console.error("Could not remove free or staging PDFs during closure", removeError);
      return jsonResponse({
        error: "Account was closed, but file cleanup could not be completed. Retry account closure.",
      }, 500);
    }
  }
  if (coverPaths.length) {
    const { error: removeError } = await context.adminClient.storage
      .from("book-covers")
      .remove(coverPaths);
    if (removeError) {
      console.error("Could not remove free book covers during closure", removeError);
      return jsonResponse({
        error: "Account was closed, but file cleanup could not be completed. Retry account closure.",
      }, 500);
    }
  }

  const { error: deleteError } = await context.adminClient.auth.admin.deleteUser(userId);
  if (deleteError) {
    console.error("Could not remove closed auth account", deleteError);
    return jsonResponse({
      error: "Account was deactivated, but authentication cleanup failed. Contact support.",
    }, 500);
  }
  return jsonResponse({ success: true });
});
