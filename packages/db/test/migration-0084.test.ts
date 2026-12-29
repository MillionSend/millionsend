import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, expect, it } from "vitest";
import { migrationsFolder } from "../src/migrate.js";

const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8")) as {
  entries: { idx: number; tag: string }[];
};
const read = (tag: string) => readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8");
const FORWARDS = journal.entries.findIndex((e) => e.tag.endsWith("_inbox_forwards_signature"));

let client: PGlite;
afterAll(() => client.close());

it("names what each earlier forward passed on, and leaves replies alone", async () => {
  client = new PGlite();
  for (const entry of journal.entries.slice(0, FORWARDS)) await client.exec(read(entry.tag));
  const one = async (query: string, params: unknown[] = []) =>
    (await client.query<{ id: string }>(query, params)).rows[0]?.id as string;
  const team = await one("insert into teams (name, slug) values ('t', 't') returning id");
  const thread = randomUUID();
  const inbox = randomUUID();
  const original = randomUUID();
  const email = () =>
    one(
      `insert into emails (team_id, "from", "to", subject) values ($1, 'desk@example.com', '["a@example.com"]', 's') returning id`,
      [team],
    );
  /** One accept's activity: its rows commit together, so they share now(). */
  const accept = (at: string, rows: [action: string, emailId: string][]) =>
    Promise.all(
      rows.map(([action, emailId]) =>
        client.query(
          "insert into inbox_activity (team_id, inbox_id, actor, action, thread_id, email_id, created_at) values ($1, $2, 'user:u1', $3, $4, $5, $6)",
          [team, inbox, action, thread, emailId, at],
        ),
      ),
    );
  const forward = await email();
  const reply = await email();
  await accept("2026-10-01T10:00:00.000123Z", [
    ["email.sent", forward],
    ["email.forwarded", original],
  ]);
  await accept("2026-10-01T10:00:00.000124Z", [["email.sent", reply]]);

  await client.exec(read(journal.entries[FORWARDS]?.tag as string));

  const { rows } = await client.query("select id, forward_of from emails order by forward_of");
  expect(rows).toEqual([
    { id: forward, forward_of: original },
    { id: reply, forward_of: null },
  ]);
});
