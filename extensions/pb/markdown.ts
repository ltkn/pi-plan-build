/**
 * The one sanitizer for model-written text pb stores or shows. Control characters go before HTML comment
 * markers (a control character inside `<!--` defeats a marker match, and stripping the marker first
 * reassembles a live one), and the stripping repeats until the text stops changing, because one removal can
 * splice the fragments of another marker together.
 */

/**
 * C0, C1, line/paragraph separators, and Unicode "invisible" / bidi controls: no control character survives.
 * (`\u202A-\u202E`/`\u2066-\u2069` bidi, `\u200E/\u200F`, `\u200B` zero-width, `\u00AD` soft hyphen,
 * `\uFEFF`, `\u180E`.) `\uFEFF` at string start is stripped by `safeLine`'s `\s` trim; elsewhere removed here.
 */
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u00AD\u180E\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g;

const MARKERS = /<!--|-->/g;

const neutralise = (text: string, flatten: (s: string) => string): string => {
  let out = flatten(text);
  for (;;) {
    const next = flatten(out.replace(CONTROL, "").replace(MARKERS, ""));
    if (next === out) return next;
    out = next;
  }
};

/** Untrusted text as one line: whitespace runs become one space, no control character or comment marker survives. */
export const safeLine = (text: string): string => neutralise(text, (s) => s.replace(/\s+/g, " ")).trim();

/** Untrusted text kept as a block: lines stay lines, a tab becomes a space, nothing else unsafe survives. */
export const safeBlock = (text: string): string =>
  text
    .split("\n")
    .map((line) => neutralise(line, (s) => s.replace(/\t/g, " ")))
    .join("\n");

/** Text cut to `limit` characters, saying how much was left out. */
export const capText = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, limit)}\n…[${text.length - limit} more characters]`);

/** Known secret shapes; a match is replaced by a marker, never echoed. */
const SECRET_PATTERNS: { re: RegExp; kind: string }[] = [
  { re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )*PRIVATE KEY-----/g, kind: "a private key" },
  { re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g, kind: "a private key" },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, kind: "an AWS access key id" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/g, kind: "a GitHub token" },
  { re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, kind: "a Slack token" },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, kind: "a JWT" },
  { re: /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}\b/gi, kind: "a bearer token" },
];

/** Replace known secret shapes with `[<kind> redacted]`. Pairs with safeLine/safeBlock; never echoes a secret. */
export function scrubSecrets(text: string): string {
  let out = text;
  for (const { re, kind } of SECRET_PATTERNS) out = out.replace(re, `[${kind} redacted]`);
  return out;
}
