/**
 * The signature the MillionSend events Worker puts on each delivery to
 * POST /cloudflare/events, in the Standard Webhooks form the platform's own
 * webhooks use: `webhook-id`, `webhook-timestamp` (unix seconds) and
 * `webhook-signature: v1,<base64 HMAC-SHA256 of "id.timestamp.body">`, keyed
 * by CLOUDFLARE_EVENTS_SECRET. WebCrypto only, so the Worker and Node share
 * this file. A timestamp outside the tolerance is refused, which bounds how
 * long a captured delivery can be replayed; the events' own dedupe keys stop
 * a replay inside it from counting twice.
 */

export const BRIDGE_HEADERS = {
  id: "webhook-id",
  timestamp: "webhook-timestamp",
  signature: "webhook-signature",
} as const;

/** How far a delivery's timestamp may sit from the receiver's clock. */
export const BRIDGE_TOLERANCE_SECONDS = 300;

const encoder = new TextEncoder();

function importKey(
  secret: string,
  usage: "sign" | "verify",
): ReturnType<typeof crypto.subtle.importKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

function toBase64(bytes: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(value);
    const out = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

const signedContent = (id: string, timestamp: string, body: string) =>
  encoder.encode(`${id}.${timestamp}.${body}`);

/** The three headers for one delivery of `body`. */
export async function signBridgeRequest(params: {
  secret: string;
  id: string;
  body: string;
  now?: Date;
}): Promise<Record<string, string>> {
  const timestamp = String(Math.floor((params.now ?? new Date()).getTime() / 1000));
  const mac = await crypto.subtle.sign(
    "HMAC",
    await importKey(params.secret, "sign"),
    signedContent(params.id, timestamp, params.body),
  );
  return {
    [BRIDGE_HEADERS.id]: params.id,
    [BRIDGE_HEADERS.timestamp]: timestamp,
    [BRIDGE_HEADERS.signature]: `v1,${toBase64(mac)}`,
  };
}

export type BridgeVerdict =
  | { ok: true }
  | { ok: false; reason: "missing_headers" | "stale_timestamp" | "bad_signature" };

/**
 * Checks a delivery against the secret. HMAC verify compares in constant
 * time; a signature header may list several space-separated `v1,` entries
 * (a sender rotating its secret), and any one matching is enough.
 */
export async function verifyBridgeRequest(params: {
  secret: string;
  headers: { get(name: string): string | null | undefined };
  body: string;
  now?: Date;
  toleranceSeconds?: number;
}): Promise<BridgeVerdict> {
  const id = params.headers.get(BRIDGE_HEADERS.id);
  const timestamp = params.headers.get(BRIDGE_HEADERS.timestamp);
  const signature = params.headers.get(BRIDGE_HEADERS.signature);
  if (!id || !timestamp || !signature) return { ok: false, reason: "missing_headers" };
  const seconds = Number(timestamp);
  const now = Math.floor((params.now ?? new Date()).getTime() / 1000);
  if (
    !/^\d+$/.test(timestamp) ||
    Math.abs(now - seconds) > (params.toleranceSeconds ?? BRIDGE_TOLERANCE_SECONDS)
  ) {
    return { ok: false, reason: "stale_timestamp" };
  }
  const key = await importKey(params.secret, "verify");
  const content = signedContent(id, timestamp, params.body);
  for (const entry of signature.split(" ")) {
    const [version, value] = entry.split(",", 2);
    if (version !== "v1" || !value) continue;
    const mac = fromBase64(value);
    if (mac && (await crypto.subtle.verify("HMAC", key, mac, content))) return { ok: true };
  }
  return { ok: false, reason: "bad_signature" };
}

/** What the Worker posts: the batch's event bodies as Cloudflare delivered them. */
export interface BridgeBatch {
  events: unknown[];
}
