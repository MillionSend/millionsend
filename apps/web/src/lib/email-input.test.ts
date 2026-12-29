import { describe, expect, it } from "vitest";
import { z } from "zod";
import { badAddresses, splitAddresses } from "./email-input";

describe("splitAddresses", () => {
  it("splits a typed or pasted list, bare and lowercase", () => {
    expect(
      splitAddresses("Leo@acme.example, mia@acme.example;ana@acme.example\r\nops@acme.example\n"),
    ).toEqual(["leo@acme.example", "mia@acme.example", "ana@acme.example", "ops@acme.example"]);
    expect(splitAddresses("leo@acme.example mia@acme.example")).toHaveLength(2);
    expect(splitAddresses(" ,; \n")).toEqual([]);
  });

  it("takes the address out of a name, even one holding a comma", () => {
    expect(
      splitAddresses('"Souza, Ana" <Ana@acme.example>, Leo de Lima <leo@acme.example>'),
    ).toEqual(["ana@acme.example", "leo@acme.example"]);
  });

  it("drops nothing it could not read", () => {
    expect(splitAddresses("leo@acme.example Ana Souza <ana@acme.example> mia")).toEqual([
      "leo@acme.example",
      "ana@acme.example",
      "mia",
    ]);
    expect(splitAddresses("Ana <ana>")).toEqual(["ana"]);
    expect(splitAddresses("<<ana@acme.example>>")).toEqual(["ana@acme.example"]);
  });

  it("reads an address copied from system mail, printed with hair spaces", () => {
    expect(splitAddresses("ana\u200a@\u200aacme\u200a.\u200aexample")).toEqual([
      "ana@acme.example",
    ]);
  });
});

it("finds the entries the server's z.email() would refuse", () => {
  const list = [
    "ana@acme.example",
    "ana+tag@mail.acme.example",
    "ana",
    "ana@",
    "ana@acme",
    "a..b@acme.example",
    ".ana@acme.example",
    "ana@acme.example.",
    "joão@acme.example",
    "",
  ];
  expect(badAddresses(list)).toEqual(list.filter((entry) => !z.email().safeParse(entry).success));
  expect(badAddresses(list)).toHaveLength(8);
});
