import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, expect, it } from "vitest";
import { migrationsFolder } from "../src/migrate.js";

const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8")) as {
  entries: { idx: number; tag: string }[];
};
const read = (tag: string) => readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8");
const RECEIVING = journal.entries.findIndex((e) => e.tag.endsWith("_inbox_receiving_enabled"));

let client: PGlite;
afterAll(() => client.close());

it("keeps every inbox receiving, without rewriting the table", async () => {
  client = new PGlite();
  for (const entry of journal.entries.slice(0, RECEIVING)) await client.exec(read(entry.tag));
  await client.exec(`
    insert into teams (name, slug) values ('t', 't');
    insert into domains (team_id, name, region) select id, 'in.example.com', 'us-east-1' from teams;
    insert into inboxes (team_id, kind, email_address, local_part, domain_id, name, safety)
      select team_id, 'agent', 'bot@in.example.com', 'bot', id, 'bot', '{}' from domains;
  `);
  const stored = async () =>
    (await client.query("select pg_relation_filenode('inboxes') as file")).rows[0];
  const before = await stored();

  await client.exec(read(journal.entries[RECEIVING]?.tag as string));

  // A rewrite would give the table a new file.
  expect(await stored()).toEqual(before);
  expect((await client.query("select receiving_enabled from inboxes")).rows).toEqual([
    { receiving_enabled: true },
  ]);
});
