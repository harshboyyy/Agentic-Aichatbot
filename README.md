# Agentic SQL Chatbot | One Report

Ask a question about sales commissions in plain English. The Next.js app streams a LangGraph workflow that selects relevant tables, asks for clarification, generates SQL and presents results as tables, charts or summaries.

For example, try **“How much did we pay out each month in 2025?”** Then ask **“Break that down by division.”** The chat carries filters across turns.

[Agent flow](Architecture_Guide/02_Agent_Flow.md) · [Decision tree](Architecture_Guide/03_Decision_Tree.md) · [Clarification logic](Architecture_Guide/05_Clarification_Logic.md)

## Run locally

Use Node.js 22.18+ and npm. You need an OpenAI API key and a PostgreSQL database with the expected commission tables. Use synthetic data and a restricted database account for development. The app sends context to OpenAI and exposes database browsing routes. Keep it local until you have configured appropriate access controls.

```bash
git clone https://github.com/harshboyyy/Agentic-Aichatbot.git
cd Agentic-Aichatbot
npm ci
cp .env.example .env
```

Set `OPENAI_API_KEY` and `SUPABASE_DB_URL` in `.env`. Set `NEXT_PUBLIC_DEV_MODE=true` to inspect the workflow and token usage. Run `npm run dev` and visit [localhost:3000](http://localhost:3000). Run `npm test` for the TypeScript tests.

## Database and notebook

The four schema CSVs describe the database. They contain no commission transactions. You must supply your own compatible data. The chat uses tables such as `commission`, `payment`, `contact` and `opportunity`. Open `/data` to inspect the connected schema.

- `upload.py` loads the schema metadata into existing metadata tables.
- **Use a disposable database for `upload_excel_to_supabase.py`.** It drops and recreates tables. It requires a separate workbook and field classification CSV, which are excluded from the repository.
- [Python notebook](OneReport_Chatbot_V8.1.ipynb) contains the exploratory workflow with saved outputs cleared.

## How the chat agent works (LangGraph)

`POST /api/chat` runs a compiled LangGraph `StateGraph` and streams newline-delimited
JSON events to the browser (each step shows up live in the UI):

1. **Routing agent** (default: `gpt-5.4`) reads a compact table **catalog** and classifies the
   message (`query` / `clarify` / `answer` / `refuse`), picking the minimal tables. It also
   asks a **time-scope follow-up** when a question is under-scoped (the data spans years and
   includes former employees), and flags whether the query is **complex**.
2. **Schema lookup** auto-expands the chosen tables with related (FK) tables, so only the
   relevant tables' full schema is loaded — not the whole database.
3. **Plan gate** — for complex/low-confidence queries, it restates the intent + assumptions
   in plain English and waits for the user's **Yes / Edit** confirmation before spending
   SQL tokens. Simple queries skip this.
4. **SQL agent** (default: `gpt-5.4`) writes one read-only `SELECT`. It can **request more tables**
   if it needs them (and loop back).
5. **Validation** guards the SQL (SELECT-only, single statement, LIMIT, no `SELECT *` on the
   big table) and dry-runs it (no rows scanned). A failed query is repaired.
6. **Query** runs it on a read-only connection (capped at 200 rows).
7. **Synthesis** (in parallel) picks the best **artifact**, streams a markdown **summary**,
   and suggests **follow-ups**. Finally a **token + cost** summary is emitted (per agent).

### Safety / guardrails

- Off-topic questions are refused at the router — the assistant only answers from the DB.
- Generated SQL is validated (`SELECT`-only, single statement, no DDL/DML), dry-run with
  `EXPLAIN`, and capped with a `LIMIT` (max 200 rows). A failed query is repaired and retried.

Models default to OpenAI reasoning models (e.g., `gpt-5.4`) and are configurable via env (`OPENAI_ROUTER_MODEL`,
`OPENAI_SQL_MODEL`, `OPENAI_SYNTH_MODEL`). Note: Reasoning models pass `reasoning_effort` instead of `temperature`.

## Project layout

```text
Architecture_Guide/                         workflow and routing diagrams
src/lib/db.ts                               Supabase Postgres pool, introspection, row caps
src/lib/sql-guard.ts                        SELECT-only validation
src/lib/table-meta.ts                       table descriptions (shared)
src/lib/agent/                              schema (dynamic), models, LangGraph graph,
                                            clarify lookup + resolution tools, synthesis, usage
src/app/api/chat/                           streaming chat endpoint
src/app/api/tables/ + api/schema/           data-explorer + ER-diagram endpoints
src/components/                             Nav, Chart (SVG), DataTable, SchemaCanvas
src/components/chat/                        chat UI, activity trail, WorkflowDiagram
src/app/page.tsx                            chat page
src/app/data/page.tsx                       data explorer (Schema)
```
