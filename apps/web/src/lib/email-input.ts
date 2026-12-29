import { regexes } from "zod/v4/core";

/**
 * An address as typed or pasted into a form, with every space taken out: no
 * address holds one, and system mail prints the reader's own address with
 * hair spaces so no mail client links it, so a copy of it must still work.
 */
export function typedEmail(value: string): string {
  return value.replace(/\s/g, "");
}

/** An address typed into a list of them, lowercase as the server stores it. */
export function typedListAddress(value: string): string {
  return typedEmail(value).toLowerCase();
}

/** An allowlist entry as typed: an address, or a domain ("acme.example", "@acme.example") as "*@domain". */
export function typedAllowlistEntry(value: string): string {
  const entry = typedListAddress(value);
  if (entry.startsWith("@")) return `*${entry}`;
  return entry.includes("@") ? entry : `*@${entry}`;
}

/** The entries of a list that are no address, by the rule the server's z.email() applies. */
export function badAddresses(list: readonly string[]): string[] {
  return list.filter((entry) => !regexes.email.test(entry));
}

/**
 * The addresses in typed or pasted text, bare and lowercase, split at commas,
 * semicolons, spaces and line breaks. "Name <ana@example.com>" gives its
 * address alone. Anything else comes back as an entry too, address or not, so
 * the field can show what it could not read.
 */
export function splitAddresses(text: string): string[] {
  return text
    .replace(/"[^"]*"(?=\s*<)/g, "")
    .split(/[,;>\r\n]/)
    .flatMap((entry) => {
      const [before = "", ...bracketed] = entry.split("<");
      const words = before.split(/[ \t\u00a0]/);
      // The words of a name go; an address in front of it was never part of the name.
      return bracketed.length === 0
        ? words
        : [...words.filter((word) => word.includes("@")), ...bracketed];
    })
    .map(typedListAddress)
    .filter(Boolean);
}
