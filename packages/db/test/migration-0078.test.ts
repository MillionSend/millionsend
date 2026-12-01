import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, expect, it } from "vitest";
import { migrationsFolder } from "../src/migrate.js";

const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8")) as {
  entries: { idx: number; tag: string }[];
};
const migration = (idx: number) => {
  const entry = journal.entries.find((e) => e.idx === idx);
  if (!entry) throw new Error(`no migration ${idx}`);
  return readFileSync(join(migrationsFolder, `${entry.tag}.sql`), "utf8");
};
const SCREEN = 78;

let client: PGlite;
afterAll(() => client.close());

it("screens every people's inbox with flags as warnings, and keeps agents holding", async () => {
  client = new PGlite();
  for (const entry of journal.entries.filter((e) => e.idx < SCREEN)) {
    await client.exec(migration(entry.idx));
  }
  const { rows: teams } = await client.query<{ id: string }>(
    "insert into teams (name, slug) values ('t', 't') returning id",
  );
  const { rows: domains } = await client.query<{ id: string }>(
    "insert into domains (team_id, name, region) values ($1, 'in.example.com', 'us-east-1') returning id",
    [teams[0]?.id],
  );
  const safety = (screening: boolean) =>
    JSON.stringify({ accept_from: "anyone", screening, send_cap: null, forward_to: [] });
  for (const [kind, screening] of [
    ["agent", true],
    ["agent", false],
    ["human", false],
  ] as const) {
    await client.query(
      `insert into inboxes (team_id, kind, email_address, local_part, domain_id, name, safety)
       values ($1, $2, $3, $3, $4, $3, $5)`,
      [
        teams[0]?.id,
        kind,
        `${kind}-${screening}@in.example.com`,
        domains[0]?.id,
        safety(screening),
      ],
    );
  }
  await client.exec(migration(SCREEN));
  const { rows } = await client.query<{ email_address: string; safety: Record<string, unknown> }>(
    "select email_address, safety from inboxes order by email_address",
  );
  expect(rows.map((r) => [r.email_address, r.safety.screening, r.safety.flag_action])).toEqual([
    ["agent-false@in.example.com", false, "quarantine"],
    ["agent-true@in.example.com", true, "quarantine"],
    ["human-false@in.example.com", true, "warn"],
  ]);
  // The rest of the rules stay as they were.
  expect(rows[2]?.safety.accept_from).toBe("anyone");
  const { rows: team } = await client.query<{ inbox_flag_action: string }>(
    "select inbox_flag_action from teams",
  );
  expect(team[0]?.inbox_flag_action).toBe("warn");
});
