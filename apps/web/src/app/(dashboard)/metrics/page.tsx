import { getDb } from "@millionsend/db";
import { cookies, headers } from "next/headers";
import { getAuth } from "@/server/auth";
import { ACTIVE_TEAM_COOKIE, getActiveMembership } from "@/server/membership";
import { fetchAllTimeCounts } from "@/server/routers/metrics";
import { resolveSupportView, SUPPORT_VIEW_COOKIE } from "@/server/support-view";
import { MetricsView } from "./metrics-view";

export default async function MetricsPage() {
  const [session, cookieStore] = await Promise.all([
    headers().then((h) => getAuth().api.getSession({ headers: h })),
    cookies(),
  ]);
  // The dashboard layout redirects a visitor without a session or a team.
  if (!session) return null;
  const db = getDb();
  const team =
    (await resolveSupportView(db, session.user.id, cookieStore.get(SUPPORT_VIEW_COOKIE)?.value)) ??
    (await getActiveMembership(db, session.user.id, cookieStore.get(ACTIVE_TEAM_COOKIE)?.value));
  if (!team) return null;
  return <MetricsView initial={await fetchAllTimeCounts(db, team.teamId)} />;
}
