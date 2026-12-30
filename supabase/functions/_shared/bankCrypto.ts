function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function getEncryptionKey(): Promise<CryptoKey> {
  const encoded = Deno.env.get("PAYOUT_ENCRYPTION_KEY");
  if (!encoded) throw new Error("PAYOUT_ENCRYPTION_KEY is not configured");
  const keyBytes = decodeBase64(encoded);
  if (keyBytes.byteLength !== 32) {
    throw new Error("PAYOUT_ENCRYPTION_KEY must decode to 32 bytes");
  }
  return await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptBankDetails(
  details: Record<string, string>,
): Promise<string> {
  const key = await getEncryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(details));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext,
  );
  return `v1.${encodeBase64(iv)}.${encodeBase64(new Uint8Array(ciphertext))}`;
}

export async function decryptBankDetails(
  encrypted: string,
): Promise<Record<string, string>> {
  const [version, encodedIv, encodedCiphertext, extra] = encrypted.split(".");
  if (version !== "v1" || !encodedIv || !encodedCiphertext || extra) {
    throw new Error("Stored payout destination has an unsupported format");
  }
  const key = await getEncryptionKey();
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decodeBase64(encodedIv) },
    key,
    decodeBase64(encodedCiphertext),
  );
  const value: unknown = JSON.parse(new TextDecoder().decode(plaintext));
  if (
    value === null || typeof value !== "object" || Array.isArray(value) ||
    Object.values(value).some((entry) => typeof entry !== "string")
  ) {
    throw new Error("Stored payout destination is invalid");
  }
  return value as Record<string, string>;
}
