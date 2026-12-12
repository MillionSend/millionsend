import { accountPath, type CloudflareEmailClient, isCloudflareNotFound } from "./client.js";

interface SuppressionWire {
  id?: unknown;
  email?: unknown;
  read_only?: unknown;
}

/**
 * Drops `address` from the account's suppression lists, account scope and
 * every sending domain's, as SES's DeleteSuppressedDestination drops it from
 * a region's. An address that was not listed reads as done; entries
 * Cloudflare marks read-only (its own policy holds) stay, and a list that
 * held only those answers `read_only`.
 */
export async function deleteAccountSuppression(
  client: CloudflareEmailClient,
  address: string,
): Promise<"removed" | "absent" | "read_only"> {
  const { result } = await client.request<SuppressionWire[] | null>(
    "GET",
    accountPath(client, "/email/sending/suppressions"),
    { query: { email: address, per_page: 100 } },
  );
  const entries = (result ?? []).filter(
    (e): e is SuppressionWire & { id: string } => typeof e.id === "string",
  );
  if (entries.length === 0) return "absent";
  const mutable = entries.filter((e) => e.read_only !== true);
  if (mutable.length === 0) return "read_only";
  for (const entry of mutable) {
    await client
      .request(
        "DELETE",
        accountPath(client, `/email/sending/suppressions/${encodeURIComponent(entry.id)}`),
      )
      // Expired or removed between the read and the delete: gone either way.
      .catch((err: unknown) => {
        if (!isCloudflareNotFound(err)) throw err;
      });
  }
  return "removed";
}
