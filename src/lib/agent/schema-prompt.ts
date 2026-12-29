// V3 replica: dictionary-driven schema prompt. DESCRIPTIONS / SYNONYM_MAP /
// MANUAL_FK_EDGES / COLUMN_DESCRIPTIONS are loaded from the Supabase
// _schema_* tables (not hardcoded). Prompt text is kept verbatim from the V3
// notebook so accuracy doesn't drift.

import { getPool, listTables, foreignKeys, getColumns, type ForeignKey } from "../db";
import { valuesBlock, dateNote } from "./value-catalog";

export const DB_NAME = "OneReport - commissions (PostgreSQL, Supabase)";

// Fixed time_context() — resolve relative time references against today's date.
export function timeContext(): string {
  const now = new Date();
  const iso = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };
  const y = now.getFullYear();
  const d30 = iso(new Date(now.getTime() - 30 * 86_400_000));
  const d90 = iso(new Date(now.getTime() - 90 * 86_400_000));
  return (
    `Today's date is ${iso(now)}. Resolve relative time references: ` +
    `'current year' = ${y} (on/after ${y}-01-01), ` +
    `'last year' = ${y - 1} (full calendar year ${y - 1}), ` +
    `'year to date' = ${y}-01-01 to ${iso(now)}, ` +
    `'last 30 days' = on/after ${d30}, ` +
    `'last 90 days' = on/after ${d90}, ` +
    "'all-time' = no date filter. Never assume a different current year."
  );
}

// Injected into every prompt that produces USER-FACING text (clarify message,
// plan/assumptions, summary, follow-ups). Verbatim from V3.
export const NON_TECHNICAL_AUDIENCE =
  "AUDIENCE: a non-technical business user. NEVER use table names, column " +
  "names, SQL keywords, or internal IDs in this text. Translate concepts " +
  "into plain business language, for example: " +
  "Sales_Division -> 'sales division'; Commission_Amount -> 'commission earned'; " +
  "Contact_Id/Contact_Name -> the rep's name; Payment_Status_Name -> 'payment status'; " +
  "Date_Contract_Signed -> 'contract signed date'; Actual_Install_Date -> 'install date'. " +
  "If you need to refer to a category whose raw value is an internal code or ID, " +
  "use its plain-English name instead, never the code.";

// ── dictionary cache (loaded from Supabase _schema_* tables) ─────────────────
let DESCRIPTIONS: Record<string, string> = {};
let SYNONYM_MAP = "TERM DISAMBIGUATION: (none loaded)";
let MANUAL_FK_EDGES: Record<string, ForeignKey[]> = {};
const COLUMN_DESCRIPTIONS = new Map<string, string>();
/** The ONE place the COLUMN_DESCRIPTIONS key is built. The writer and one of
 *  the readers used to spell it differently (NUL vs a space), so every
 *  columnDescription() lookup silently returned nothing. Keep all access here. */
const colKey = (table: string, column: string) => `${table}\u0000${column}`;
let SYNONYM_TERMS: Array<{ term: string; resolvesTo: string; note: string }> = [];

let _dictPromise: Promise<void> | null = null;

/** Loads the data dictionary from Supabase. Each source table is loaded with its
 *  own try/catch so a partial failure degrades gracefully instead of bricking. */
export async function ensureDictionary(force = false): Promise<void> {
  if (_dictPromise && !force) return _dictPromise;
  _dictPromise = (async () => {
    const pool = getPool();
    // The four dictionary tables are independent, and the database is ~127ms away
    // (Tokyo) — loading them in sequence pays that round trip four times over.
    const loadDescriptions = async () => {
      try {
        const r = await pool.query<{ table_name: string; description: string }>(
          "SELECT table_name, description FROM _schema_dictionary WHERE NOT exclude_from_use"
        );
        DESCRIPTIONS = Object.fromEntries(r.rows.map((x) => [x.table_name, x.description]));
      } catch (e) {
        console.warn(`⚠ Could not load _schema_dictionary (${e}). Table descriptions will be minimal.`);
      }
    };

    const loadSynonyms = async () => {
      try {
        const r = await pool.query<{ term: string; resolves_to: string; note: string | null }>(
          "SELECT term, resolves_to, note FROM _schema_synonyms ORDER BY term"
        );
        SYNONYM_TERMS = r.rows.map((x) => ({ term: x.term, resolvesTo: x.resolves_to, note: x.note || "" }));
        const lines = SYNONYM_TERMS.map((s) => `  - '${s.term}' -> ${s.resolvesTo}. ${s.note}`);
        SYNONYM_MAP =
          "TERM DISAMBIGUATION (apply these before picking tables/columns):\n" + lines.join("\n");
      } catch (e) {
        console.warn(`⚠ Could not load _schema_synonyms (${e}). No term disambiguation available.`);
      }
    };

    const loadSyntheticFks = async () => {
      try {
        const r = await pool.query<{ from_table: string; from_column: string; to_table: string; to_column: string }>(
          "SELECT from_table, from_column, to_table, to_column FROM _schema_synthetic_fks"
        );
        MANUAL_FK_EDGES = {};
        for (const x of r.rows) {
          (MANUAL_FK_EDGES[x.from_table] ??= []).push({ from: x.from_column, table: x.to_table, to: x.to_column });
        }
      } catch (e) {
        console.warn(`⚠ Could not load _schema_synthetic_fks (${e}). Relying only on real DB foreign keys.`);
      }
    };

    const loadColumnDescriptions = async () => {
      try {
        const r = await pool.query<{ table_name: string; column_name: string; description: string }>(
          "SELECT table_name, column_name, description FROM _schema_columns"
        );
        COLUMN_DESCRIPTIONS.clear();
        for (const x of r.rows) COLUMN_DESCRIPTIONS.set(colKey(x.table_name, x.column_name), x.description);
      } catch (e) {
        console.warn(`⚠ Could not load _schema_columns (${e}). Column listings show name/type only.`);
      }
    };

    await Promise.all([loadDescriptions(), loadSynonyms(), loadSyntheticFks(), loadColumnDescriptions()]);
  })();
  return _dictPromise;
}

/** Synonym terms whose text appears in the question (case-insensitive substring). */
export function matchedSynonymTerms(question: string): Array<{ term: string; resolvesTo: string; note: string }> {
  const ql = question.toLowerCase();
  return SYNONYM_TERMS.filter((s) => ql.includes(s.term.toLowerCase()));
}

/** Description of one column from `_schema_columns`, if the dictionary has one.
 *  Case-insensitive so a lowercase catalog reference resolves against the DB's
 *  CamelCase column names. */
export function columnDescription(table: string, column: string): string | undefined {
  const exact = COLUMN_DESCRIPTIONS.get(colKey(table, column));
  if (exact) return exact;
  const want = colKey(table, column).toLowerCase();
  for (const [k, v] of COLUMN_DESCRIPTIONS) if (k.toLowerCase() === want) return v;
  return undefined;
}

/** Tables the dictionary documents — used by the startup coverage check. */
export function dictionaryTables(): string[] {
  return Object.keys(DESCRIPTIONS);
}

/** Description of one table from `_schema_dictionary`, if it has one. */
export function tableDescription(table: string): string | undefined {
  return DESCRIPTIONS[table];
}

/**
 * V7 startup check: the dictionary and the database should describe the same
 * set of tables. A table with no dictionary row is invisible to the agent's
 * reasoning; a dictionary row with no table points at something that was
 * dropped or renamed. Logged once, never fatal.
 */
export function validateDictionaryCoverage(): { missingDocs: string[]; phantomRows: string[] } {
  let dbTables: string[] = [];
  try {
    dbTables = listTables();
  } catch {
    return { missingDocs: [], phantomRows: [] };
  }
  const documented = new Set(dictionaryTables());
  const missingDocs = dbTables.filter((t) => !documented.has(t));
  const phantomRows = dictionaryTables().filter((t) => !dbTables.includes(t));

  if (missingDocs.length) {
    console.warn(`⚠ Tables in the DB with no _schema_dictionary row: ${missingDocs.join(", ")}`);
  }
  if (phantomRows.length) {
    console.warn(`⚠ _schema_dictionary rows with no matching table: ${phantomRows.join(", ")}`);
  }
  return { missingDocs, phantomRows };
}

export function tableCatalog(): string {
  return (
    listTables()
      .map((t) => `- ${t}: ${DESCRIPTIONS[t] ?? "(table)"}`)
      .join("\n") +
    "\n\n" +
    SYNONYM_MAP
  );
}

export function expandWithNeighbors(tables: string[]): string[] {
  const out = [...new Set(tables)];
  for (const t of [...out]) {
    const edges = [...foreignKeys(t), ...(MANUAL_FK_EDGES[t] ?? [])];
    for (const fk of edges) if (!out.includes(fk.table)) out.push(fk.table);
  }
  return out;
}

function columnLine(table: string, name: string, sqlType: string): string {
  // Case-INSENSITIVE: the dictionary is maintained by hand and the DB has been
  // re-uploaded with different casing before. An exact-match lookup silently
  // dropped every description from this block while the UI kept showing them.
  const desc = columnDescription(table, name);
  return desc ? `${name} (${sqlType}) — ${desc}` : `${name} (${sqlType})`;
}

/**
 * The identifier-quoting rule, DERIVED from the live schema.
 *
 * This used to be a hardcoded sentence claiming the columns were all lowercase.
 * That was true when it was written (v4), stopped being true when the data was
 * re-uploaded in CamelCase, and was never updated — so the prompt told the model
 * to write `c.sales_division` while the schema listing right above it showed
 * `Sales_Division`, and the pre-flight then rejected the query with "column does
 * not exist" on SQL that was otherwise correct.
 *
 * Reading it off `information_schema` means a future re-upload can't strand it
 * again, whichever way the casing goes.
 */
function casingRule(tables: string[] = []): string {
  let anyUpper = false;
  const samples: string[] = [];
  try {
    // Illustrate with columns from the tables THIS query actually loaded, and
    // prefer real data columns over *_Id — the example is what the model copies.
    const scan = tables.length ? tables : listTables();
    for (const t of scan) {
      for (const c of getColumns(t)) {
        if (!/[A-Z]/.test(c.name)) continue;
        anyUpper = true;
        if (samples.length < 3 && !/_id$/i.test(c.name)) samples.push(`${t}."${c.name}"`);
      }
    }
  } catch {
    /* schema not loaded — fall through to the safe, always-quote rule */
  }

  if (anyUpper) {
    return (
      "  - IDENTIFIER QUOTING: this database has CASE-SENSITIVE column names " +
      "(capitalised, e.g. Commission_Amount). PostgreSQL folds unquoted identifiers to " +
      "lower case, so EVERY column MUST be written in double quotes exactly as it appears " +
      `in the schema above — e.g. ${samples.join(", ") || 'commission."Commission_Amount"'}. ` +
      "Writing it unquoted or lowercased WILL FAIL. Table names stay unquoted and lowercase; " +
      "aliases you invent (AS gross_commission) need no quotes.\n"
    );
  }
  return (
    "  - IDENTIFIER QUOTING: every column name in this database is lower case, so write " +
    "columns unquoted and lowercase (c.sales_division). Do not add double quotes.\n"
  );
}

export function schemaFor(tableNames: string[]): string {
  const allt = listTables();
  const use = tableNames.filter((t) => allt.includes(t));
  const chosen = use.length ? use : allt;

  const blocks = chosen.map((t) => {
    let cols: string;
    try {
      cols = getColumns(t).map((c) => columnLine(t, c.name, c.type)).join("\n    ");
    } catch {
      cols = "(schema unavailable)";
    }
    return `${t} - ${DESCRIPTIONS[t] ?? ""}\n  columns:\n    ${cols}`;
  });

  const rels: string[] = [];
  for (const t of chosen) {
    const edges = [...foreignKeys(t), ...(MANUAL_FK_EDGES[t] ?? [])];
    for (const fk of edges) if (chosen.includes(fk.table)) rels.push(`  ${t}.${fk.from} -> ${fk.table}.${fk.to}`);
  }
  const others = allt.filter((t) => !chosen.includes(t));

  let txt =
    `Database: ${DB_NAME}\n${timeContext()}\n` +
    "Dialect: PostgreSQL (Supabase). Money USD (can be negative = reclaim). " +
    dateNote() + "\n\nTABLES\n" + // V6: derived at startup, not hardcoded
    blocks.join("\n\n");
  if (rels.length) txt += "\n\nRELATIONSHIPS\n" + rels.join("\n");
  if (others.length) txt += "\n\nOTHER AVAILABLE TABLES (set request_tables to load one): " + others.join(", ");
  const vb = valuesBlock(chosen); // V6: real enum values — no invented literals
  if (vb) txt += "\n\n" + vb;
  txt +=
    "\n\nGUIDANCE\n" +
    "  - Always use explicit JOIN ... ON ... syntax.\n" +
    "  - 'commission earned' = commission.Commission_Amount; " +
    "'amount paid' = SUM(payment.Amount) with Payment_Status_Name='Approved'.\n" +
    // NOTE: there used to be a 'net commission' line here pointing at a
    // commission_reductions table, and a join rule using commission.Sales_Force_Id.
    // NEITHER EXISTS in this database — both were inherited from an older schema.
    // They contradicted SQL RULES 9 and 6 respectively (which forbid inventing a
    // reductions column and mandate the Opportunity_Id join), so the prompt was
    // simultaneously requiring and forbidding the same thing. Deductions really
    // live in commissions_identifiers via application_metadata — see the
    // TERM DISAMBIGUATION block below, which has the correct definition.
    "  - Only opportunity carries the milestone dates; reach it via " +
    "commission.Opportunity_Id = opportunity.Opportunity_Id. opportunity has 5+ date " +
    "columns (Demo_Date, Date_Contract_Signed, Actual_Install_Date, Roofing/Battery " +
    "dates) — pick the one matching the question's specific milestone using the column " +
    "descriptions above, do not default silently without checking which milestone " +
    "the question actually means.\n" +
    "  - A PAYMENT question is dated by payment.Payment_Due_Date, not by an install " +
    "date. And when a date filter is applied to a LEFT JOINed table, put it in the JOIN " +
    "... ON clause, NOT in WHERE — a WHERE condition on the right-hand table silently " +
    "turns a LEFT JOIN back into an INNER JOIN and drops every row you left-joined to keep.\n" +
    "  - LOOKUP-TABLE COUNTS: if asked 'how many X types/statuses/categories' and X " +
    "is a small lookup table (commission_type, payment_status, payment_type, " +
    "commission_rule_trigger, plan_header), return the count AND the actual list of " +
    "names in the same query (e.g. select the name column directly, or use " +
    "STRING_AGG to list them alongside COUNT) — never a bare COUNT with no names. " +
    "The person asking should be able to say what the categories ARE, not just how " +
    "many there are.\n" +
    "  - TEXT MATCHING: use ILIKE for case-insensitive comparison, consistently. " +
    "(LIKE is case-SENSITIVE in PostgreSQL, so the two are not interchangeable — " +
    "mixing them makes whether a value matches depend on which rule was followed.)\n" +
    casingRule(chosen) +
    "  - COMMISSION JOIN RULE: join commission to opportunity using only " +
    "commission.opportunity_id = opportunity.opportunity_id. " +
    "Never add an extra condition like " +
    "AND opportunity.trinity_salesperson_id = contact.contact_id — " +
    "that incorrectly filters out commissions earned by other roles. " +
    "The commission table identifies the earner via commission.contact_id.\n" +
    "  - DIVISION DATE RULE: each sales_division uses a different date column. " +
    "Direct + Traditional: filter on opportunity.actual_install_date. " +
    "Outreach: filter on opportunity.demo_date. " +
    "Use a CASE expression when spanning multiple divisions:\n" +
    "      SUM(CASE WHEN c.sales_division IN ('Sales- Direct','Sales- Traditional')\n" +
    "               AND o.actual_install_date BETWEEN @start AND @end\n" +
    "               THEN cm.commission_amount\n" +
    "          WHEN c.sales_division = 'Sales- Outreach'\n" +
    "               AND o.demo_date BETWEEN @start AND @end\n" +
    "               THEN cm.commission_amount\n" +
    "          ELSE 0 END) AS commission_earned\n" +
    SYNONYM_MAP;
  return txt;
}
