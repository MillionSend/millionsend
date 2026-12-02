import type { CampaignFingerprintKind } from "@millionsend/db/schema";
import { decodeEntities, extractImageRefs, stripHiddenElements } from "./abuse-judge/body.js";
import { abuseRules, DEFAULT_ABUSE_RULES, fromAbuseRules } from "./abuse-rules.js";
import { stripInvisible } from "./customer-text.js";
import { extractAnchors, visibleText } from "./email-insights.js";
import { sha256Hex } from "./hash.js";
import { ownerDomain, registeredName } from "./org-domain.js";
import { parseMailbox } from "./sender-address.js";

/**
 * The fingerprints that tie a returning phisher to a team suspended for
 * phishing, and the rules that compare them. Only teams suspended for
 * phishing are ever compared, so the fuzzy rules below can be generous
 * enough to see through a renamed campaign and still stay clear of
 * legitimate senders. Exact kinds (phone, text hash, card, IP, address)
 * match on equal values.
 */

export interface Fingerprint {
  kind: CampaignFingerprintKind;
  value: string;
}

/*
 * The fuzzy rules' numbers come from the detection rules
 * (`limits.fingerprints`); the exports are the built-in values.
 * - displayNameMinWords, displayNameMaxExtraWords: display names both need
 *   this many distinctive words, the shorter's all in the longer, which may
 *   carry this many more ("Service Facture Vexto").
 * - subjectMinWords, subjectMinSimilarity: subjects both need this many
 *   words, numbers left out, and this much overlap between their word sets
 *   (shared over all), so only near-identical lines meet.
 * - domainMinWords, domainMinCoverage: one name's distinctive words, at
 *   least this many, all found in the other name, making up this share of
 *   its letters. domainMinWordLength: shorter words in a domain name (fr,
 *   bnp, app) tell nothing apart. domainSameNameMinLength: two sending
 *   domains with one name under different suffixes match from this length.
 * - textHashMinLetters: visible text shorter than this, in letters, is not
 *   a template worth a hash.
 */
const BUILT_IN = DEFAULT_ABUSE_RULES.limits.fingerprints;
export const DISPLAY_NAME_MIN_WORDS = BUILT_IN.displayNameMinWords;
export const DISPLAY_NAME_MAX_EXTRA_WORDS = BUILT_IN.displayNameMaxExtraWords;
export const SUBJECT_MIN_WORDS = BUILT_IN.subjectMinWords;
export const SUBJECT_MIN_SIMILARITY = BUILT_IN.subjectMinSimilarity;
export const DOMAIN_MIN_WORDS = BUILT_IN.domainMinWords;
export const DOMAIN_MIN_COVERAGE = BUILT_IN.domainMinCoverage;
export const DOMAIN_MIN_WORD_LENGTH = BUILT_IN.domainMinWordLength;
export const DOMAIN_SAME_NAME_MIN_LENGTH = BUILT_IN.domainSameNameMinLength;
/**
 * A phone number is compared by its last digits: the same line with or
 * without its country code or trunk 0. Stored fingerprints are keyed by it,
 * so it is no rule: changing it would orphan every stored phone.
 */
export const PHONE_KEY_DIGITS = 9;
export const TEXT_HASH_MIN_LETTERS = BUILT_IN.textHashMinLetters;
const limits = () => abuseRules().limits.fingerprints;

/**
 * The longest value kept or compared, per kind: free text (sender names,
 * subjects) to 256 characters, the rest to its natural size (a domain name,
 * an address, an IPv6 address, a card fingerprint, the phone digits, a
 * SHA-256). Every index entry stays far under Postgres's 2.7 KB btree limit.
 */
const VALUE_MAX: Record<CampaignFingerprintKind, number> = {
  display_name: 256,
  subject: 256,
  sending_domain: 253,
  link_domain: 253,
  address: 254,
  ip: 45,
  card: 64,
  phone: PHONE_KEY_DIGITS,
  text_hash: 64,
};

/** A fingerprint with its value cut to its kind's limit, on code points; both sides of a comparison are built here. */
export function fingerprint(kind: CampaignFingerprintKind, value: string): Fingerprint {
  const max = VALUE_MAX[kind];
  if (value.length <= max) return { kind, value };
  return {
    kind,
    value: Array.from(value.slice(0, max * 2))
      .slice(0, max)
      .join(""),
  };
}

/*
 * lists.roleWords: words that name a role rather than a sender, folded as
 * fingerprintWords folds them ("Support", "Equipe Financeiro" or "No reply"
 * says nothing about who sent the mail). lists.hostnameWords: words every
 * platform, mailer and lure puts in its hostnames; a domain made of them
 * says nothing about who holds it.
 */
const ruleSets = fromAbuseRules(({ lists }) => ({
  roleWords: new Set(lists.roleWords),
  hostnameWords: new Set(lists.hostnameWords),
}));

/** Digits joined by the spaces, dots, dashes and brackets numbers are written with. */
const PHONE_RUN = /\+?\(?\d[\d\s().-]{6,}\d/g;
/** A Brazilian number as written: the area code in brackets, then 8 or 9 digits split by a dash. */
const BR_PHONE = /^\(\d{2}\)\s?9?\d{4}-?\d{4}$/;
/** Toll-free and non-geographic service numbers (0800, 0300). */
const SERVICE_PHONE = /^0[38]00/;
/** A word that puts a number to call or message right after it, as the text before the number folds. */
const PHONE_WORD =
  /\b(?:tel|telefone|telephone|phone|fone|celular|whats?app|zap|call|ligue|ligar|appelez|appeler)\b[^\d+(]{0,24}$/;
const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/gi;

/** Lowercase, accents and compatibility forms folded, invisible characters gone. */
function fold(text: string): string {
  return stripInvisible(text)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}

/**
 * The words of a name, subject or domain: runs of letters and digits,
 * folded, a plural "s" dropped from words of five letters or more so
 * "Factures" meets "facture" and "vextos" meets "vexto".
 */
function fingerprintWords(text: string): string[] {
  return (fold(text).match(/[\p{L}\p{N}]+/gu) ?? []).map((word) =>
    word.length >= 5 && word.endsWith("s") ? word.slice(0, -1) : word,
  );
}

function senderWords(name: string): Set<string> {
  return new Set(
    fingerprintWords(name).filter(
      (word) => word.length > 1 && !/^\d+$/.test(word) && !ruleSets().roleWords.has(word),
    ),
  );
}

/**
 * "Facture Vexto" meets "Factures Vexto" and "Service Facture Vexto", never
 * "Vexto Video", and a lone "Facture" or "Support" meets nothing.
 */
export function displayNamesMatch(a: string, b: string): boolean {
  const [small, large] = [senderWords(a), senderWords(b)].sort((x, y) => x.size - y.size) as [
    Set<string>,
    Set<string>,
  ];
  return (
    small.size >= limits().displayNameMinWords &&
    large.size - small.size <= limits().displayNameMaxExtraWords &&
    [...small].every((word) => large.has(word))
  );
}

function subjectWords(subject: string): Set<string> {
  return new Set(fingerprintWords(subject).filter((word) => !/\d/.test(word)));
}

/**
 * Near-identical subjects: "Votre facture Vexto du 02/10 est disponible"
 * meets the same line dated 04/10 and the one without "du"; "Votre colis est
 * disponible" stays apart. Numbers are left out, since dates, amounts and
 * order numbers change from one email to the next.
 */
export function subjectsMatch(a: string, b: string): boolean {
  const x = subjectWords(a);
  const y = subjectWords(b);
  if (x.size < limits().subjectMinWords || y.size < limits().subjectMinWords) return false;
  const shared = [...x].filter((word) => y.has(word)).length;
  return shared / (x.size + y.size - shared) >= limits().subjectMinSimilarity;
}

function nameWords(name: string): string[] {
  return [
    ...new Set(
      fingerprintWords(name).filter(
        (word) =>
          word.length >= limits().domainMinWordLength &&
          !/\d/.test(word) &&
          !ruleSets().hostnameWords.has(word),
      ),
    ),
  ];
}

/** Whether `words` all appear in `letters` and make up enough of them. */
function covers(words: string[], letters: string): boolean {
  if (words.length < limits().domainMinWords || !words.every((word) => letters.includes(word))) {
    return false;
  }
  const length = words.reduce((sum, word) => sum + word.length, 0);
  return length >= limits().domainMinCoverage * letters.length;
}

/**
 * vexto-cadeaux.example, vextos-cadeaux.example and
 * cadeaux-vexto.example all meet: the words of one name are all in the
 * other, in any order, with or without hyphens, and nearly fill it. A name
 * made of one word, or of the words every hostname uses, never matches
 * that way; two sending domains of the same longer name under different
 * suffixes do.
 */
export function domainsMatch(a: Fingerprint, b: Fingerprint): boolean {
  const nameA = registeredName(a.value) ?? a.value;
  const nameB = registeredName(b.value) ?? b.value;
  const lettersA = fold(nameA).replace(/[^\p{L}\p{N}]+/gu, "");
  const lettersB = fold(nameB).replace(/[^\p{L}\p{N}]+/gu, "");
  if (covers(nameWords(nameA), lettersB) || covers(nameWords(nameB), lettersA)) return true;
  return (
    a.kind === "sending_domain" &&
    b.kind === "sending_domain" &&
    lettersA.length >= limits().domainSameNameMinLength &&
    lettersA === lettersB
  );
}

/**
 * The last digits of each phone number in the text: a run of 9 to 15 digits
 * written the way phones are (an international "+", a 0800 or 0300 service
 * number, a Brazilian "(11) 98765-4321"), or right after a word like
 * "tel", "WhatsApp" or "ligue". A CPF or an order number has none of these
 * and is left out.
 */
export function phoneKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const match of text.matchAll(PHONE_RUN)) {
    const run = match[0];
    const digits = run.replace(/\D/g, "");
    if (digits.length < PHONE_KEY_DIGITS || digits.length > 15) continue;
    if (
      run.startsWith("+") ||
      SERVICE_PHONE.test(digits) ||
      BR_PHONE.test(run) ||
      PHONE_WORD.test(fold(text.slice(Math.max(0, match.index - 48), match.index)))
    ) {
      keys.add(digits.slice(-PHONE_KEY_DIGITS));
    }
  }
  return [...keys];
}

/**
 * The hash of the visible text reduced to its words: folded, with numbers,
 * links and addresses dropped, so one template sent to different people on
 * different days hashes alike. Null for text too short to be a template.
 */
export function visibleTextHash(text: string): string | null {
  const words = fold(text)
    .replace(/https?:\/\/\S+|\S+@\S+/g, " ")
    .replace(/[^\p{L}]+/gu, " ")
    .trim();
  return words.replace(/ /g, "").length >= limits().textHashMinLetters ? sha256Hex(words) : null;
}

function linkDomain(href: string): string | null {
  if (!/^https?:\/\//i.test(href)) return null;
  try {
    return ownerDomain(new URL(href).hostname);
  } catch {
    return null;
  }
}

export interface FingerprintMessage {
  from: string;
  subject: string;
  html: string | null;
  text: string | null;
}

/**
 * What one email carries: its sender's display name and domain, its
 * subject, the domains its links lead to, the phone numbers in what it
 * shows, and the hash of its visible text.
 */
export function messageFingerprints(message: FingerprintMessage): Fingerprint[] {
  const out: Fingerprint[] = [];
  const sender = parseMailbox(message.from);
  if (sender?.name?.trim()) out.push(fingerprint("display_name", sender.name.trim()));
  if (sender) {
    const domain = sender.address.slice(sender.address.lastIndexOf("@") + 1).toLowerCase();
    out.push(fingerprint("sending_domain", domain));
  }
  if (message.subject.trim()) out.push(fingerprint("subject", message.subject.trim()));
  const shown =
    message.html === null
      ? (message.text ?? "")
      : decodeEntities(visibleText(stripHiddenElements(message.html).html));
  const hrefs = [
    ...(message.html === null ? [] : extractAnchors(message.html).map((anchor) => anchor.href)),
    ...((message.text ?? "").match(URL_IN_TEXT) ?? []),
  ];
  for (const domain of new Set(hrefs.flatMap((href) => linkDomain(href) ?? []))) {
    out.push(fingerprint("link_domain", domain));
  }
  for (const key of phoneKeys(`${message.subject}\n${shown}\n${message.text ?? ""}`)) {
    out.push(fingerprint("phone", key));
  }
  const hash = visibleTextHash(shown);
  if (hash) out.push(fingerprint("text_hash", hash));
  return out;
}

/** Whether a team's fingerprint matches a stored one: the fuzzy rules for names, subjects and domains, equality for the rest. */
export function fingerprintsMatch(mine: Fingerprint, stored: Fingerprint): boolean {
  switch (mine.kind) {
    case "display_name":
      return stored.kind === "display_name" && displayNamesMatch(mine.value, stored.value);
    case "subject":
      return stored.kind === "subject" && subjectsMatch(mine.value, stored.value);
    case "sending_domain":
    case "link_domain":
      return (
        (stored.kind === "sending_domain" || stored.kind === "link_domain") &&
        domainsMatch(mine, stored)
      );
    default:
      return stored.kind === mine.kind && stored.value === mine.value;
  }
}

/** The first greeting and the one or two words after it, where a merge field puts a name. */
const GREETING_NAME =
  /\b(?:ola|oi|hi|hello|hey|dear|hola|bonjour|prezad[oa]s?|car[oa]s?|querid[oa]s?|bom dia|boa tarde|boa noite)\b[\s,!]+\p{L}+(?:\s+\p{L}+)?/u;
const ADDRESS_IN_TEXT = /[^\s<>"'()]+@[^\s<>"'()]+\.[a-z]{2,}/gi;
/** A display name short enough to be a merge field: one or two name-length words. */
const NAME_FIELD = /^\p{L}{2,20}(?: \p{L}{2,20})?$/u;

export interface ContentKeyMessage extends FingerprintMessage {
  replyTo: readonly string[] | null;
  /** Its To recipients: a lone recipient's short display name is masked out as a merge field. */
  to: readonly string[];
  /** Every destination screening resolved for it (screening teamDestinationStanding `all`). */
  destinations: readonly string[];
  attachments: number;
}

/**
 * One key for every copy of a template a team sends: the sender, Reply-To,
 * subject, every word the judge reads (the preheader, the visible body, the
 * text the stripper hides, the text part), every destination screening
 * resolves (redirect targets, form actions, links in files), the images it
 * shows, the phone numbers and addresses it names, and how many files it
 * carries. Numbers in the words are dropped (order and invoice numbers
 * differ per copy), and so are the name after the first greeting and, for a
 * single recipient, the first whole-word match of a one- or two-word display
 * name (merge fields). What a lure would swap — a destination, an image, a
 * phone number, an address to pay or write to, a sender, any other word —
 * stays in the key, so a switch is a new key.
 */
export function contentKey(message: ContentKeyMessage): string {
  const own = new Set<string>();
  let name: string[] | null = null;
  for (const recipient of message.to) {
    const mailbox = parseMailbox(recipient);
    if (mailbox) own.add(mailbox.address.toLowerCase());
    const folded = fold(mailbox?.name ?? "")
      .trim()
      .replace(/\s+/g, " ");
    if (message.to.length === 1 && NAME_FIELD.test(folded)) name = folded.split(" ");
  }
  const words = (text: string) => {
    const tokens = fold(text)
      .replace(URL_IN_TEXT, " ")
      .replace(ADDRESS_IN_TEXT, " ")
      .replace(GREETING_NAME, " ")
      .split(/[^\p{L}]+/u)
      .filter((word) => word.length > 0);
    if (name) {
      const at = tokens.findIndex((_, i) => name?.every((word, j) => tokens[i + j] === word));
      if (at >= 0) tokens.splice(at, name.length);
    }
    return tokens.join(" ");
  };
  // The body the judge reads (readBody): a blank HTML part means the text part.
  const html = message.html?.trim() ? message.html : null;
  const stripped = html === null ? null : stripHiddenElements(html);
  const shown =
    stripped === null ? (message.text ?? "") : decodeEntities(visibleText(stripped.html));
  const preview = stripped ? decodeEntities(stripped.preview) : "";
  const hidden = stripped ? decodeEntities(stripped.hidden) : "";
  const textPart = stripped ? (message.text ?? "") : "";
  const images =
    html === null
      ? []
      : extractImageRefs(html).map((ref) =>
          /^https?:/i.test(ref.src) ? ref.src.toLowerCase() : ref.src,
        );
  const everything = `${message.subject}\n${preview}\n${shown}\n${hidden}\n${message.text ?? ""}`;
  const addresses = new Set(
    (everything.match(ADDRESS_IN_TEXT) ?? [])
      .map((address) => address.toLowerCase())
      .filter((address) => !own.has(address)),
  );
  return sha256Hex(
    JSON.stringify([
      fold(message.from).trim(),
      [...(message.replyTo ?? [])].map((r) => fold(r).trim()).sort(),
      words(message.subject),
      words(preview),
      words(shown),
      words(hidden),
      words(textPart),
      [...message.destinations].sort(),
      [...new Set(images)].sort(),
      phoneKeys(everything).sort(),
      [...addresses].sort(),
      message.attachments,
    ]),
  );
}
