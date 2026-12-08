// The names of rows that existed before the app was connected, sent once by `install-triggers`
// (server: POST /api/record_names, RecordNameSnapshot). Names are otherwise learned only from captured
// changes, so a row nobody changes since (a service, a plan) stays unnamed where another row points at it
// ("Created service integration #7652…"). The same rules as the Supabase install's
// ezlogs.send_record_names: only tables another table points at by a foreign key, never a table of
// people or accounts, nor one with a person's name, email or phone column; a single-column primary key;
// the name column in the server's order (name, title, number, label, <record>number); at most 1,000
// rows a table and 10,000 in all. The server drops lists of phones or addresses, ids and secrets again.

export interface RecordName {
  table: string;
  id: string;
  name: string;
}

const PER_TABLE = 1000;
const TOTAL = 10_000;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

// <record>number for a table ("invoices" → "invoicenumber"), as the Supabase install's numbered_norm.
const NUMBERED = `(CASE WHEN t ~ 'ies$' THEN left(t, -3) || 'y' WHEN t ~ '(ss|us|is)$' THEN t
                        WHEN t ~ '(xes|ches|shes|sses)$' THEN left(t, -2) WHEN t ~ 's$' THEN left(t, -1) ELSE t END || 'number')`;

export const NAMED_TABLES_SQL = `
SELECT c.relname AS table_name, k.attname AS pk,
       -- the tables it points at by a foreign key on a column unique on its own: one row per that row
       ARRAY(SELECT CASE WHEN t.relnamespace = 'public'::regnamespace THEN t.relname ELSE t.relnamespace::regnamespace::text || '.' || t.relname END
               FROM pg_constraint f JOIN pg_class t ON t.oid = f.confrelid
               JOIN pg_index u ON u.indrelid = f.conrelid AND u.indisunique AND u.indnkeyatts = 1 AND f.conkey = ARRAY[u.indkey[0]]
              WHERE f.contype = 'f' AND f.conrelid = c.oid) AS one_to_one,
       (SELECT a.attname FROM pg_attribute a, LATERAL (SELECT lower(replace(c.relname, '_', '')) AS t) n
         WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> k.attname
           AND lower(replace(a.attname, '_', '')) = ANY (ARRAY['name', 'title', 'number', 'label', ${NUMBERED}])
         ORDER BY array_position(ARRAY['name', 'title', 'number', 'label', ${NUMBERED}], lower(replace(a.attname, '_', ''))), a.attnum
         LIMIT 1) AS name_column
  FROM pg_class c
  JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary AND i.indnkeyatts = 1
  JOIN pg_attribute k ON k.attrelid = c.oid AND k.attnum = i.indkey[0]
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
   AND EXISTS (SELECT 1 FROM pg_constraint f JOIN pg_class r ON r.oid = f.conrelid
                WHERE f.contype = 'f' AND f.confrelid = c.oid AND f.conrelid <> c.oid AND r.relnamespace = 'public'::regnamespace)
   AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                    AND lower(replace(a.attname, '_', '')) ~ '(firstname|lastname|fullname|givenname|familyname|displayname|email|phone)')
 ORDER BY greatest(c.reltuples, 0), c.oid`;

// A table of people, of the roles they play or of the accounts they belong to, by its name (whole or its
// last word), singular: the Supabase install's people_table and the server's
// RecordNameSnapshot::PEOPLE_TABLE_NOUNS (a server spec keeps the three lists the same).
const PEOPLE = /^(user|owner|author|creator|assignee|reporter|account|company|tenant|organization|org|team|workspace|member|customer|client|profile|person|contact|employee|recipient|invitee|inviter|sender|approver|reviewer|requester|actor|parent|people)$/;

function singular(name: string): string {
  const t = name.toLowerCase().replace(/_/g, "");
  if (/ies$/.test(t)) return `${t.slice(0, -3)}y`;
  if (/(ss|us|is)$/.test(t)) return t;
  if (/(xes|ches|shes|sses)$/.test(t)) return t.slice(0, -2);
  if (/s$/.test(t)) return t.slice(0, -1);
  return t;
}

export function peopleTable(table: string): boolean {
  return [table, table.replace(/^.*_/, "")].some((n) => PEOPLE.test(singular(n)));
}

const SENSITIVE_KEY = /(password|passwd|secret|token|api_?key|private_?key|salt|hash)/i;
// A list of phones, addresses or network addresses is named by them (the Supabase install's is_personal_table);
// a table of secrets or sessions never has names worth sending.
const PERSONAL_TABLE = /(phones?|address(es)?|ips?)$/i;
const SECRET_TABLE = /(token|secret|password|session|credential|api_?key)s?$/i;

type Query = (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>;

/**
 * The names to send, by the rules above, for the tables EZLogs captures (`tracked`: the install's own
 * list, so `--tables=none` or a table left out sends nothing). Never throws: a table it can't read is
 * left out.
 */
export async function collectRecordNames(query: Query, tracked: ReadonlyArray<string>): Promise<RecordName[]> {
  const names: RecordName[] = [];
  const captured = new Set(tracked);
  if (captured.size === 0) return names;
  // Bounded reads: a slow table never holds the install.
  await query("SET statement_timeout = '5s'");
  const { rows } = await query(NAMED_TABLES_SQL);
  for (const row of rows) {
    const table = String(row.table_name ?? "");
    const pk = String(row.pk ?? "");
    const column = row.name_column == null ? "" : String(row.name_column);
    if (!column || !captured.has(table) || !IDENT.test(table) || !IDENT.test(pk) || !IDENT.test(column)) continue;
    if (peopleTable(table) || PERSONAL_TABLE.test(table) || SECRET_TABLE.test(table) || SENSITIVE_KEY.test(pk) || SENSITIVE_KEY.test(column)) continue;
    // One row per person or per sign-in account (an instructor for a user): its names are people's names.
    const oneToOne = Array.isArray(row.one_to_one) ? (row.one_to_one as unknown[]).map(String) : [];
    if (oneToOne.some((t) => t === "auth.users" || peopleTable(t.replace(/^.*\./, "")))) continue;
    const room = Math.min(PER_TABLE, TOTAL - names.length);
    if (room <= 0) break;
    try {
      // The newest rows first, then those with a name: never a scan of a table whose names are mostly empty.
      const found = await query(
        `SELECT id, name FROM (SELECT "${pk}"::text AS id, left(btrim("${column}"::text), 120) AS name FROM public."${table}" ` +
          `ORDER BY "${pk}" DESC LIMIT ${room}) s WHERE name IS NOT NULL AND name <> ''`,
      );
      for (const r of found.rows) {
        const id = r.id == null ? "" : String(r.id);
        const name = r.name == null ? "" : String(r.name);
        if (id && name && id.length <= 200 && name !== id) names.push({ table, id, name });
      }
    } catch {
      // a table locked or unreadable right now: left unnamed
    }
  }
  return names;
}

/** POSTs the names to the app's EZLogs server. Returns how many it stored, or an error to print. */
export async function sendRecordNames(
  names: RecordName[],
  options: { serverUrl: string; token: string; fetchImpl?: typeof fetch },
): Promise<{ stored: number } | { error: string }> {
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${options.serverUrl.replace(/\/+$/, "")}/api/record_names`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${options.token}` },
      body: JSON.stringify({ names }),
      signal: AbortSignal.timeout(30_000), // the triggers are installed: never hang the CLI after them
    });
    if (!response.ok) return { error: `the server answered ${response.status}` };
    const body = (await response.json().catch(() => ({}))) as { stored?: unknown };
    return { stored: typeof body.stored === "number" ? body.stored : 0 };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
