/**
 * The one sanitizer for model-written text pb stores or shows. Control characters go before HTML comment
 * markers (a control character inside `<!--` defeats a marker match, and stripping the marker first
 * reassembles a live one), and the stripping repeats until the text stops changing, because one removal can
 * splice the fragments of another marker together.
 */

/** C0, C1, and the two line/paragraph separators. */
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;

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
