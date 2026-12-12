import { createCloudflareClient } from "../src/client.js";

export interface RecordedCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  authorization: string | null;
}

type Route = (call: RecordedCall) => { status?: number; body: unknown } | undefined;

/** A client over a scripted fetch: each route answers the calls it recognizes, in order. */
export function fakeClient(routes: Route[]) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: RecordedCall = {
      method: init?.method ?? "GET",
      path: url.pathname.replace(/^\/client\/v4/, ""),
      query: Object.fromEntries(url.searchParams),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      authorization: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    for (const route of routes) {
      const answer = route(call);
      if (answer) {
        return new Response(JSON.stringify(answer.body), {
          status: answer.status ?? 200,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return new Response(
      JSON.stringify({ success: false, errors: [{ code: 7003, message: "No route" }] }),
      { status: 404 },
    );
  }) as typeof fetch;
  const client = createCloudflareClient({
    accountId: "acc123",
    apiToken: "token",
    fetch: fetchImpl,
  });
  return { client, calls };
}

export const ok = (result: unknown, resultInfo?: Record<string, unknown>) => ({
  body: { success: true, errors: [], messages: [], result, result_info: resultInfo ?? null },
});

export const fail = (status: number, code: number, message: string) => ({
  status,
  body: { success: false, errors: [{ code, message }], messages: [], result: null },
});
