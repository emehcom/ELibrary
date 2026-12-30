import { corsHeaders } from "../_shared/cors.ts";
import {
  formatMinorAmount,
} from "../_shared/flutterwave.ts";
import {
  isResponse,
  isUuid,
  jsonResponse,
  parseJsonObject,
  requireMarketplaceUser,
} from "../_shared/marketplace.ts";
import { getEnabledCurrencyMinorUnit } from "../_shared/flutterwave.ts";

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

  const { data: prepared, error: prepareError } = await context.adminClient.rpc(
    "prepare_external_order",
    {
      p_buyer_user_id: context.user.id,
      p_book_id: body.bookId,
      p_idempotency_key: body.idempotencyKey,
    },
  );
  if (prepareError) {
    if (prepareError.message.includes("already owned")) {
      return jsonResponse({ error: "You already own this book" }, 409);
    }
    console.error("Could not prepare paid-book order", prepareError);
    return jsonResponse({ error: "Could not prepare checkout" }, 500);
  }
  const order = Array.isArray(prepared) ? prepared[0] : null;
  if (!order || typeof order.order_id !== "string") {
    console.error("Checkout preparation returned no order");
    return jsonResponse({ error: "Could not prepare checkout" }, 500);
  }
  if (order.order_state === "paid") {
    return jsonResponse({ orderId: order.order_id, alreadyPaid: true });
  }
  if (order.order_state !== "pending") {
    return jsonResponse({
      error: "This checkout is no longer active. Start a new checkout.",
    }, 409);
  }
  if (typeof order.checkout_url === "string" && order.checkout_url !== "") {
    return jsonResponse({
      orderId: order.order_id,
      checkoutUrl: order.checkout_url,
    });
  }
  if (
    typeof order.total_minor !== "number" ||
    !Number.isSafeInteger(order.total_minor) ||
    order.total_minor <= 0 ||
    typeof order.currency !== "string" ||
    typeof order.checkout_ref !== "string"
  ) {
    console.error("Checkout preparation returned invalid payment details");
    return jsonResponse({ error: "Could not prepare checkout" }, 500);
  }
  const minorUnit = await getEnabledCurrencyMinorUnit(
    context.adminClient,
    order.currency,
  );
  if (minorUnit === null) {
    return jsonResponse({ error: "Currency is not enabled for checkout" }, 409);
  }

  const secretKey = Deno.env.get("FLW_SECRET_KEY");
  const redirectUrl = Deno.env.get("MARKETPLACE_PAYMENT_RETURN_URL");
  if (!secretKey || !redirectUrl) {
    console.error("Flutterwave checkout environment is incomplete");
    return jsonResponse({ error: "Checkout is temporarily unavailable" }, 503);
  }
  let callback: URL;
  try {
    callback = new URL(redirectUrl);
  } catch {
    console.error("Marketplace payment return URL is invalid");
    return jsonResponse({ error: "Checkout is temporarily unavailable" }, 503);
  }
  if (callback.protocol !== "https:") {
    console.error("Marketplace payment return URL must use HTTPS");
    return jsonResponse({ error: "Checkout is temporarily unavailable" }, 503);
  }

  const { data: payment, error: paymentError } = await context.adminClient.auth
    .admin.getUserById(context.user.id);
  if (paymentError || !payment.user?.email) {
    console.error("Could not retrieve checkout customer email", paymentError);
    return jsonResponse({ error: "Could not prepare checkout" }, 500);
  }

  let response: Response;
  try {
    response = await fetch("https://api.flutterwave.com/v3/payments", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tx_ref: order.checkout_ref,
        amount: formatMinorAmount(order.total_minor, minorUnit),
        currency: order.currency,
        redirect_url: callback.toString(),
        customer: { email: payment.user.email },
        meta: { order_id: order.order_id },
        customizations: { title: "Elibrary book purchase" },
      }),
    });
  } catch (error) {
    console.error("Flutterwave checkout request failed", error);
    return jsonResponse({ error: "Could not start payment checkout" }, 502);
  }
  const paymentResult = parseJsonObject(await response.json().catch(() => null));
  const paymentData = parseJsonObject(paymentResult?.data);
  const checkoutUrl = typeof paymentData?.link === "string"
    ? paymentData.link
    : null;
  if (!response.ok || paymentResult?.status !== "success" || !checkoutUrl) {
    console.error("Flutterwave rejected checkout creation", {
      status: response.status,
      providerStatus: paymentResult?.status,
    });
    return jsonResponse({ error: "Could not start payment checkout" }, 502);
  }
  let hostedUrl: URL;
  try {
    hostedUrl = new URL(checkoutUrl);
  } catch {
    return jsonResponse({ error: "Payment provider returned an invalid URL" }, 502);
  }
  if (
    hostedUrl.protocol !== "https:" ||
    hostedUrl.hostname !== "checkout.flutterwave.com"
  ) {
    console.error("Flutterwave returned a non-hosted checkout URL");
    return jsonResponse({ error: "Payment provider returned an invalid URL" }, 502);
  }

  const { error: attachError } = await context.adminClient.rpc(
    "attach_flutterwave_checkout",
    { p_order_id: order.order_id, p_checkout_url: hostedUrl.toString() },
  );
  if (attachError) {
    console.error("Could not persist Flutterwave checkout URL", attachError);
    return jsonResponse({ error: "Could not save checkout session" }, 500);
  }
  return jsonResponse({
    orderId: order.order_id,
    checkoutUrl: hostedUrl.toString(),
  });
});
