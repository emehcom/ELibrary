export function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

export async function sha256Hex(value: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", value);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function toPostgresBytea(hex: string): string {
  return `\\x${hex}`;
}

export function formatMinorAmount(amountMinor: number, minorUnit: number): string {
  if (
    !Number.isSafeInteger(amountMinor) || amountMinor <= 0 ||
    !Number.isInteger(minorUnit) || minorUnit < 0 || minorUnit > 4
  ) {
    throw new Error("Invalid currency amount");
  }
  const digits = String(amountMinor).padStart(minorUnit + 1, "0");
  if (minorUnit === 0) return digits;
  const split = digits.length - minorUnit;
  return `${digits.slice(0, split)}.${digits.slice(split)}`;
}

export function parseProviderAmount(
  amount: unknown,
  minorUnit: number,
): number | null {
  if (
    (typeof amount !== "number" && typeof amount !== "string") ||
    !Number.isInteger(minorUnit) || minorUnit < 0 || minorUnit > 4
  ) return null;
  const value = String(amount);
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  if (fraction.slice(minorUnit).replace(/0/g, "") !== "") return null;
  const fractionalMinor = fraction.slice(0, minorUnit).padEnd(minorUnit, "0");
  try {
    const minor = BigInt(whole) * (10n ** BigInt(minorUnit)) +
      BigInt(fractionalMinor || "0");
    const number = Number(minor);
    return Number.isSafeInteger(number) ? number : null;
  } catch {
    return null;
  }
}

export function verifyFlutterwaveWebhook(req: Request): boolean {
  const expected = Deno.env.get("FLW_WEBHOOK_SECRET_HASH");
  const received = req.headers.get("verif-hash");
  return Boolean(expected && received && constantTimeEqual(received, expected));
}

export async function getEnabledCurrencyMinorUnit(
  adminClient: {
    rpc: (
      functionName: string,
      args?: Record<string, unknown>,
    ) => Promise<{ data: unknown; error: unknown }>;
  },
  currency: string,
): Promise<number | null> {
  const { data, error } = await adminClient.rpc(
    "get_enabled_marketplace_currencies",
  );
  if (error) {
    console.error("Could not load enabled marketplace currencies", error);
    return null;
  }
  if (!Array.isArray(data)) return null;
  const row = data.find((entry) =>
    typeof entry === "object" && entry !== null &&
    "code" in entry && entry.code === currency
  ) as { minor_unit?: unknown } | undefined;
  return typeof row?.minor_unit === "number" ? row.minor_unit : null;
}
