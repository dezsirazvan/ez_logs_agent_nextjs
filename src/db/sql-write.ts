// Whether a SQL statement writes: INSERT / UPDATE / DELETE / MERGE, or a WITH whose
// body writes. One rule for every database client the agent tags (node-postgres,
// postgres.js): only writes are tagged with the request's correlation id and actor,
// so a read never pays for the tagging (a transaction and set_config round trips).
// A write hidden in a function call (`select my_fn()`) is not seen as one: its rows
// carry no tag and are sent as their own action (never guessed onto a request).

const LEADING_NOISE = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()+/;
const WRITE_VERB = /^(?:insert|update|delete|merge)\b/i;
const WRITE_WORD = /\b(?:insert|update|delete|merge)\b/i;

/** The statement without its leading whitespace, comments and parentheses. @internal */
export function sqlHead(text: string): string {
  return text.replace(LEADING_NOISE, "");
}

/** @internal */
export function isWriteSql(text: string): boolean {
  const head = sqlHead(text);
  if (WRITE_VERB.test(head)) return true;
  return /^with\b/i.test(head) && WRITE_WORD.test(text);
}
