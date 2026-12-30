// ticket — SELF-CONTAINED entry for opencode 2.2.1:
// 2.2.1 stages the entry file before execution, so relative imports
// resolve against the staging base, not the plugin directory. This
// entry therefore inlines TicketStore — no imports outside bun/node
// builtins. todo-protocol.ts is import-free and ships unchanged.
//
// THE SURFACE (issue #18, make misuse unrepresentable): one tool per
// action — ticket_add, ticket_get, ticket_list, ticket_comment,
// ticket_status, ticket_rules, ticket_help — each with its own small
// schema that DECLARES its required params, so a call missing them is a
// schema violation at the harness layer, visible in the tool definition
// before any call is emitted. There is no `action` string to spell
// wrongly. Every failure returns a structured envelope:
//   { code: "E_…", message: "… — recover with one call: ticket_help",
//     corrected_call: { …complete args, received values kept, the REAL
//       owner session id filled in where the ticket is known… } }
// A failing model re-emits corrected_call verbatim and succeeds — no
// prose-interpretation step where it can go off the rails.
//
// THE CONTRACT: a ticket is an IMMUTABLE record with an APPEND-ONLY
// comment stream; STATUS is the only field that ever changes. session_id
// IS the opencode session id — one id, no other. Access is by ticket number.
//
// The built-in todowrite list is the hot, ordered todo list. This store
// is COLD storage: the durable ticket rows plus the GLOBAL SEQUENCER
// (its autoincrement id is the only global ticket number).
// Framework-free (bun:sqlite + node:fs) so it can be unit-tested with
// bun:test without loading opencode. The one mutation (set_status) is
// reachable only inside the owner's namespace, and the todowrite mirror
// closes only the flushing session's rows. The plugin stamps last_actor
// from the harness-reported sessionID, so the audit trail is ground
// truth and never caller input.
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"

export interface TicketRow {
  id: number
  created_at: string
  updated_at: string
  todo: string
  status: string
  type: string
  deleted: number
  rollout_id: string
  last_actor: string | null
  md_content: string | null
}

export interface TicketComment {
  id: number
  ticket_id: number
  created_at: string
  content: string
  author_rollout_id: string | null
}

// add creates the immutable record: todo is the one-line summary,
// md_content the spec written ONCE at creation (the body is never
// rewritten — comments are the record after this).
export interface AddInput {
  todo: string
  rollout_id: string
  type?: string
  md_content?: string | null
}

// setStatus is the ONLY mutation: status is the only mutable field.
export interface SetStatusInput {
  rollout_id: string
  status: string
  last_actor?: string | null
}

export interface ListFilter {
  rollout_id?: string
  status?: string
  type?: string
  types?: string[]
  includeDeleted?: boolean
  all?: boolean
}

const STATUSES = new Set(["pending", "in_progress", "completed", "cancelled", "superseded"])

export const TYPE_ENUM = ["unknown", "task", "bug", "feature", "chore", "milestone"] as const
const TYPES = new Set<string>(TYPE_ENUM)

// The ticket database is the shared registry of tickets, so it lives in the
// opencode config tree, NOT in any repo: one database, every repo. Override
// with TICKET_DB_HOME for tests and isolation.
export function ticketDbPath(): string {
  const root = process.env.TICKET_DB_HOME || join(homedir(), ".config", "opencode", "opencode_ticketing")
  return join(root, "ticket.db")
}

export class TicketStore {
  private db: Database

  constructor(dbPath: string = ticketDbPath()) {
    mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new Database(dbPath)
    this.db.exec("PRAGMA journal_mode = WAL;")
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ticket (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        todo TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        rollout_id TEXT NOT NULL,
        last_actor TEXT,
        md_content TEXT
      );
      CREATE TABLE IF NOT EXISTS ticket_comment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        content TEXT NOT NULL,
        author_rollout_id TEXT,
        FOREIGN KEY (ticket_id) REFERENCES ticket(id)
      );
    `)
    this.migrate()
  }

  // Idempotent additive migrations (issue #25, #29): the type column with a
  // NOT NULL default 'unknown' and the soft-delete boolean deleted (NOT NULL
  // DEFAULT 0) backfill existing rows; legacy code that does not know the
  // columns keeps working (verified on a hot copy). Index creation is
  // naturally idempotent via IF NOT EXISTS.
  private migrate() {
    const names = (this.db.query("PRAGMA table_info(ticket)").all() as any[]).map((r) => r.name)
    if (!names.includes("type")) {
      this.db.run(`ALTER TABLE ticket ADD COLUMN type TEXT NOT NULL DEFAULT 'unknown'`)
    }
    if (!names.includes("deleted")) {
      this.db.run(`ALTER TABLE ticket ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`)
    }
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_ticket_type ON ticket(type)`)
  }

  private now(): string {
    return new Date().toISOString()
  }

  private assertStatus(status?: string) {
    if (status !== undefined && !STATUSES.has(status))
      throw new Error(`status must be one of ${[...STATUSES].join("|")}, got "${status}"`)
  }

  // assertOwner is the namespace gate: the one mutation (set_status) is
  // permitted only inside the caller's own namespace. Refusals name the
  // owning session so a caller that guessed wrong can see who holds it.
  private assertOwner(row: TicketRow, rolloutId: string, action: string) {
    if (row.rollout_id !== rolloutId)
      throw new Error(
        `${action} refused: ticket ${row.id} belongs to session "${row.rollout_id}", not "${rolloutId}"`,
      )
  }

  // add is the GLOBAL SEQUENCER: it returns the permanent, globally unique
  // ticket number. rollout_id is the owning session id and is mandatory.
  // md_content is persisted when supplied — the spec is written ONCE, here.
  // Status starts pending; the todo mirror or set_status moves it after.
  add(input: AddInput): TicketRow {
    if (!input.todo) throw new Error("add requires 'todo' (the one-line summary)")
    if (!input.rollout_id) throw new Error("add requires 'rollout_id' (your session id)")
    const type = input.type ?? "unknown"
    if (!TYPES.has(type)) throw new Error(`type must be one of ${TYPE_ENUM.join("|")}, got "${type}"`)
    const ts = this.now()
    this.db.run(
      `INSERT INTO ticket (created_at, updated_at, todo, status, type, rollout_id, last_actor, md_content)
       VALUES (?, ?, ?, 'pending', ?, ?, NULL, ?)`,
      [ts, ts, input.todo, type, input.rollout_id, input.md_content ?? null],
    )
    return this.get(Number((this.db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id))!
  }

  get(id: number): TicketRow | undefined {
    return (
      (this.db
        .query("SELECT id, created_at, updated_at, todo, status, type, deleted, rollout_id, last_actor, md_content FROM ticket WHERE id = ?")
        .get(id) as TicketRow | null) ?? undefined
    )
  }

  // list returns ONE session's tickets by default (rollout_id = the session
  // id to query — required); all=true drops that gate and lists every
  // session's tickets. An agent must know which session id it is querying.
  list(filter: ListFilter = {}): TicketRow[] {
    const where: string[] = []
    const params: string[] = []
    if (!filter.all && filter.rollout_id !== undefined) {
      where.push("rollout_id = ?")
      params.push(filter.rollout_id)
    }
    if (filter.status !== undefined) {
      where.push("status = ?")
      params.push(filter.status)
    }
    if (filter.type !== undefined) {
      where.push("type = ?")
      params.push(filter.type)
    }
    if (filter.types?.length) {
      where.push(`type IN (${filter.types.map(() => "?").join(", ")})`)
      params.push(...filter.types)
    }
    // soft delete (issue #29): hidden by default, including all=true; includeDeleted reveals them
    if (!filter.includeDeleted) {
      where.push("deleted = 0")
    }
    const sql = `SELECT id, created_at, updated_at, todo, status, type, deleted, rollout_id, last_actor, md_content FROM ticket ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id`
    return this.db.query(sql).all(...params) as TicketRow[]
  }

  // setStatus is the ONLY mutation on an otherwise immutable ticket.
  // Owner-gated: only the session that owns the ticket may change its
  // status. superseded is the re-scope verb: set it and name the
  // replacement ticket in a comment (comments are the record).
  setStatus(id: number, input: SetStatusInput): TicketRow | undefined {
    this.assertStatus(input.status)
    const current = this.get(id)
    if (!current) return undefined
    this.assertOwner(current, input.rollout_id, "set_status")
    // superseding (issue #29) marks the old ticket soft-deleted: it leaves the
    // visible list but stays in the DB, recoverable with include_deleted.
    const deleted = input.status === "superseded" ? 1 : current.deleted
    this.db.run(
      `UPDATE ticket SET status = ?, last_actor = ?, updated_at = ?, deleted = ? WHERE id = ?`,
      [input.status, input.last_actor ?? current.last_actor, this.now(), deleted, id],
    )
    return this.get(id)
  }

  // syncStatuses MIRRORS the built-in todo list onto the ticket rows: every
  // todo item whose content starts with "N:" (or "N.") carries the global
  // ticket number N, and the item's status is written to ticket N. Called
  // mechanically on every todowrite flush (see the plugin hook), so closing a
  // todo item IS closing its ticket — the model cannot forget. SCOPED TO THE
  // FLUSHING SESSION (the harness reports its sessionID): a flush can only
  // change tickets that session owns. Returns the ids whose status changed.
  syncStatuses(items: Array<{ content?: unknown; status?: unknown }>, rolloutId: string): number[] {
    if (!rolloutId) throw new Error("syncStatuses requires the flushing session's rollout id")
    const changed: number[] = []
    for (const item of items) {
      if (typeof item?.content !== "string" || typeof item?.status !== "string") continue
      if (!STATUSES.has(item.status)) continue
      const m = item.content.match(/^\s*(\d+)\s*[.:)\]-]/)
      if (!m) continue
      const row = this.get(Number(m[1]))
      if (!row || row.rollout_id !== rolloutId || row.status === item.status) continue
      this.setStatus(row.id, { rollout_id: rolloutId, status: item.status })
      changed.push(row.id)
    }
    return changed
  }

  // appendComment adds an immutable comment to a ticket. Comments are SHORT
  // go/no-go notes — done / not done / blocked. No owner gate: comments are
  // reports, not mutations — any session may append, one at a time. The
  // author is the calling session, stamped for provenance.
  appendComment(ticketId: number, content: string, authorRolloutId?: string | null): TicketComment {
    const row = this.get(ticketId)
    if (!row) throw new Error(`no ticket with number ${ticketId}`)
    const ts = this.now()
    this.db.run(
      `INSERT INTO ticket_comment (ticket_id, created_at, content, author_rollout_id)
       VALUES (?, ?, ?, ?)`,
      [ticketId, ts, content, authorRolloutId ?? null],
    )
    return this.db
      .query("SELECT id, ticket_id, created_at, content, author_rollout_id FROM ticket_comment WHERE id = ?")
      .get(Number((this.db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id)) as TicketComment
  }

  // getComments returns all comments for a ticket, oldest first.
  getComments(ticketId: number): TicketComment[] {
    return this.db
      .query("SELECT id, ticket_id, created_at, content, author_rollout_id FROM ticket_comment WHERE ticket_id = ? ORDER BY created_at, id")
      .all(ticketId) as TicketComment[]
  }

  close() {
    this.db.close()
  }
}

// 2.2 Promise plugin API: default export { id, setup }; hooks registered
// imperatively in setup. No imports: the tools' input/output are hand-written
// JSON Schema, so the file loads standalone.

let store: TicketStore | undefined
function getStore(): TicketStore {
  if (!store) store = new TicketStore(ticketDbPath())
  return store
}

// ─── Structured error envelope (issue #18) ────────────────────────────────
// Every failure returns {code, message, corrected_call}. corrected_call is
// the COMPLETE args object: received values kept, missing ones filled — the
// REAL owner session id where the ticket is known, a "<fill: …>" placeholder
// only where nothing can be derived. A failing model re-emits it verbatim.

const HELP_HINT = " — recover with one call: ticket_help"

export function fail(code: string, message: string, correctedCall: Record<string, unknown>): { content: string } {
  return { content: JSON.stringify({ code, message: message + HELP_HINT, corrected_call: correctedCall }, null, 2) }
}

function ok(payload: unknown): { content: string } {
  return { content: JSON.stringify(payload, null, 2) }
}

// The DB column is rollout_id (private store detail); the VISIBLE surface is
// session_id. Every row/comment that leaves a tool goes through these mappers
// so no internal name ever leaks (issue #27).
function rowWire(row: TicketRow) {
  const { rollout_id, ...rest } = row
  return { ...rest, session_id: rollout_id }
}

function commentWire(c: TicketComment) {
  const { author_rollout_id, ...rest } = c
  return { ...rest, author_session_id: author_rollout_id }
}

// Parsed envelope or null — for tests and callers that want the structure.
export function parseEnvelope(content: string): { code: string; message: string; corrected_call: Record<string, unknown> } | null {
  try {
    const o = JSON.parse(content)
    if (typeof o?.code === "string" && typeof o?.message === "string" && o?.corrected_call && typeof o.corrected_call === "object") return o
    return null
  } catch {
    return null
  }
}

// ─── RFC 8927 legal parameter sets (issue #18) ────────────────────────────
// The authoritative definition of each tool's legal parameters is a JSON
// Type Definition schema (RFC 8927). JTD rejects additional members by
// default, so the legal set IS the schema: anything not declared here is
// a validation error before the handler runs. The validators below are
// GENERATED code — jtd-codegen from
// prompt-cult/json-type-definition-RFC-8927 (release nightly-20261103,
// MIT), AOT output, no schema interpretation at runtime — hand-inlined
// so the entry stays self-contained (2.2.1 stages one file). Regenerate
// with `jtd-codegen --target js <tool>.json`, one schema per tool.

export const ADD_JTD = {
  properties: { todo: { type: "string" } },
  optionalProperties: {
    md_content: { type: "string" },
    type: { enum: [...TYPE_ENUM] },
  },
}

export const GET_JTD = { properties: { id: { type: "uint32" } } }

// list's params are individually optional; the session_id-OR-all rule is
// the runtime check (it owns the self-healing corrected_call).
export const LIST_JTD = {
  optionalProperties: {
    session_id: { type: "string" },
    status: { enum: ["pending", "in_progress", "completed", "cancelled", "superseded"] },
    type: { enum: [...TYPE_ENUM] },
    types: { elements: { type: "string" } },
    include_deleted: { type: "boolean" },
    all: { type: "boolean" },
  },
}

export const COMMENT_JTD = { properties: { id: { type: "uint32" }, content: { type: "string" } } }

export const STATUS_JTD = {
  properties: {
    id: { type: "uint32" },
    session_id: { type: "string" },
    status: { enum: ["pending", "in_progress", "completed", "cancelled", "superseded"] },
  },
}

export const NONE_JTD = { properties: {} }

const STATUS_ENUM = ["pending", "in_progress", "completed", "cancelled", "superseded"]

export function jtdValidateAdd(instance: any) {
  const e: any[] = []
  if (instance === null || typeof instance !== "object" || Array.isArray(instance)) {
    e.push({ instancePath: "", schemaPath: "/properties" })
  } else {
    if (!("todo" in instance) || instance["todo"] === undefined) e.push({ instancePath: "", schemaPath: "/properties/todo" })
    else {
      if (typeof instance["todo"] !== "string") e.push({ instancePath: "/todo", schemaPath: "/properties/todo/type" })
    }
    if ("md_content" in instance && instance["md_content"] !== undefined) {
      if (typeof instance["md_content"] !== "string") e.push({ instancePath: "/md_content", schemaPath: "/optionalProperties/md_content/type" })
    }
    if ("type" in instance && instance["type"] !== undefined) {
      if (typeof instance["type"] !== "string" || !TYPE_ENUM.includes(instance["type"] as any)) e.push({ instancePath: "/type", schemaPath: "/optionalProperties/type/enum" })
    }
    for (const k in instance) {
      if (k !== "todo" && k !== "md_content" && k !== "type") e.push({ instancePath: "/" + k, schemaPath: "" })
    }
  }
  return e
}

export function jtdValidateGet(instance: any) {
  const e: any[] = []
  if (instance === null || typeof instance !== "object" || Array.isArray(instance)) {
    e.push({ instancePath: "", schemaPath: "/properties" })
  } else {
    if (!("id" in instance) || instance["id"] === undefined) e.push({ instancePath: "", schemaPath: "/properties/id" })
    else {
      if (typeof instance["id"] !== "number" || !Number.isInteger(instance["id"]) || instance["id"] < 0 || instance["id"] > 4294967295) e.push({ instancePath: "/id", schemaPath: "/properties/id/type" })
    }
    for (const k in instance) {
      if (k !== "id") e.push({ instancePath: "/" + k, schemaPath: "" })
    }
  }
  return e
}

export function jtdValidateList(instance: any) {
  const e: any[] = []
  if (instance === null || typeof instance !== "object" || Array.isArray(instance)) {
    e.push({ instancePath: "", schemaPath: "/optionalProperties" })
  } else {
    if ("all" in instance && instance["all"] !== undefined) {
      if (typeof instance["all"] !== "boolean") e.push({ instancePath: "/all", schemaPath: "/optionalProperties/all/type" })
    }
    if ("session_id" in instance && instance["session_id"] !== undefined) {
      if (typeof instance["session_id"] !== "string") e.push({ instancePath: "/session_id", schemaPath: "/optionalProperties/session_id/type" })
    }
    if ("status" in instance && instance["status"] !== undefined) {
      if (typeof instance["status"] !== "string" || !STATUS_ENUM.includes(instance["status"])) e.push({ instancePath: "/status", schemaPath: "/optionalProperties/status/enum" })
    }
    if ("type" in instance && instance["type"] !== undefined) {
      if (typeof instance["type"] !== "string" || !TYPE_ENUM.includes(instance["type"] as any)) e.push({ instancePath: "/type", schemaPath: "/optionalProperties/type/enum" })
    }
    if ("types" in instance && instance["types"] !== undefined) {
      if (!Array.isArray(instance["types"]) || instance["types"].some((t: any) => typeof t !== "string")) e.push({ instancePath: "/types", schemaPath: "/optionalProperties/types/elements/type" })
    }
    if ("include_deleted" in instance && instance["include_deleted"] !== undefined) {
      if (typeof instance["include_deleted"] !== "boolean") e.push({ instancePath: "/include_deleted", schemaPath: "/optionalProperties/include_deleted/type" })
    }
    for (const k in instance) {
      if (k !== "all" && k !== "session_id" && k !== "status" && k !== "type" && k !== "types" && k !== "include_deleted") e.push({ instancePath: "/" + k, schemaPath: "" })
    }
  }
  return e
}

export function jtdValidateComment(instance: any) {
  const e: any[] = []
  if (instance === null || typeof instance !== "object" || Array.isArray(instance)) {
    e.push({ instancePath: "", schemaPath: "/properties" })
  } else {
    if (!("content" in instance) || instance["content"] === undefined) e.push({ instancePath: "", schemaPath: "/properties/content" })
    else {
      if (typeof instance["content"] !== "string") e.push({ instancePath: "/content", schemaPath: "/properties/content/type" })
    }
    if (!("id" in instance) || instance["id"] === undefined) e.push({ instancePath: "", schemaPath: "/properties/id" })
    else {
      if (typeof instance["id"] !== "number" || !Number.isInteger(instance["id"]) || instance["id"] < 0 || instance["id"] > 4294967295) e.push({ instancePath: "/id", schemaPath: "/properties/id/type" })
    }
    for (const k in instance) {
      if (k !== "content" && k !== "id") e.push({ instancePath: "/" + k, schemaPath: "" })
    }
  }
  return e
}

export function jtdValidateStatus(instance: any) {
  const e: any[] = []
  if (instance === null || typeof instance !== "object" || Array.isArray(instance)) {
    e.push({ instancePath: "", schemaPath: "/properties" })
  } else {
    if (!("id" in instance) || instance["id"] === undefined) e.push({ instancePath: "", schemaPath: "/properties/id" })
    else {
      if (typeof instance["id"] !== "number" || !Number.isInteger(instance["id"]) || instance["id"] < 0 || instance["id"] > 4294967295) e.push({ instancePath: "/id", schemaPath: "/properties/id/type" })
    }
    if (!("session_id" in instance) || instance["session_id"] === undefined) e.push({ instancePath: "", schemaPath: "/properties/session_id" })
    else {
      if (typeof instance["session_id"] !== "string") e.push({ instancePath: "/session_id", schemaPath: "/properties/session_id/type" })
    }
    if (!("status" in instance) || instance["status"] === undefined) e.push({ instancePath: "", schemaPath: "/properties/status" })
    else {
      if (typeof instance["status"] !== "string" || !STATUS_ENUM.includes(instance["status"])) e.push({ instancePath: "/status", schemaPath: "/properties/status/enum" })
    }
    for (const k in instance) {
      if (k !== "id" && k !== "session_id" && k !== "status") e.push({ instancePath: "/" + k, schemaPath: "" })
    }
  }
  return e
}

export function jtdValidateNone(instance: any) {
  const e: any[] = []
  if (instance === null || typeof instance !== "object" || Array.isArray(instance)) {
    e.push({ instancePath: "", schemaPath: "/optionalProperties" })
  } else {
    for (const k in instance) {
      e.push({ instancePath: "/" + k, schemaPath: "" })
    }
  }
  return e
}

// jtdFail maps a JTD error onto the stable envelope codes (issue #18):
// missing required param → E_<TOOL>_MISSING_<PARAM>; wrong type or illegal
// enum value → E_<TOOL>_BAD_<PARAM>; unknown key → E_<TOOL>_EXTRA_PROPERTY.
function jtdFail(tool: string, errors: any[], corrected: Record<string, unknown>): { content: string } {
  const first = errors[0]
  const lower = tool.toLowerCase()
  const missing = /^\/properties\/(\w+)$/.exec(first.schemaPath || "")
  if (missing)
    return fail(`E_${tool}_MISSING_${missing[1].toUpperCase()}`, `ticket_${lower} requires '${missing[1]}'`, corrected)
  const bad = /^\/(?:properties|optionalProperties)\/(\w+)\/(type|enum)$/.exec(first.schemaPath || "")
  if (bad) {
    const what =
      bad[2] === "enum"
        ? `ticket_${lower}: '${bad[1]}' is not one of the legal values (${STATUS_ENUM.join("|")})`
        : `ticket_${lower}: '${bad[1]}' has the wrong type`
    return fail(`E_${tool}_BAD_${bad[1].toUpperCase()}`, what, corrected)
  }
  const extra = /^\/(\w+)$/.exec(first.instancePath || "")
  if ((first.schemaPath || "") === "" && extra)
    return fail(
      `E_${tool}_EXTRA_PROPERTY`,
      `'${extra[1]}' is not a legal parameter of ticket_${lower} — the legal set is exactly its declared params`,
      corrected,
    )
  return fail(`E_${tool}_NOT_AN_OBJECT`, `ticket_${lower} takes an object with exactly its declared params`, corrected)
}

// ─── Per-tool schemas: misuse is unrepresentable (issue #18) ───────────────
// Each tool declares its own required params and additionalProperties:false,
// so junk keys and missing params are schema violations at the harness layer,
// visible in the tool definition before any call is emitted.

export const ADD_INPUT = {
  type: "object",
  additionalProperties: false,
  properties: {
    todo: { type: "string", description: "one-line summary" },
    type: { type: "string", description: `one of ${TYPE_ENUM.join("|")} — optional, default unknown` },
    md_content: { type: "string", description: "the spec, written ONCE at creation — the immutable body" },
  },
  required: ["todo"],
}

export const GET_INPUT = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "number", description: "ticket number" },
  },
  required: ["id"],
}

// No top-level oneOf/anyOf/allOf here: a strict upstream (the Beam endpoint)
// rejects any function schema whose top level is not a plain object — it fails
// the whole session with invalid_function_parameters (issue #22). The XOR
// (session_id or all) is enforced at runtime by executeList instead, where the
// rejection is a self-healing envelope rather than a dead session.
export const LIST_INPUT = {
  type: "object",
  additionalProperties: false,
  properties: {
    session_id: { type: "string", description: "the session id to query (required unless all=true)" },
    status: { type: "string", description: "pending | in_progress | completed | cancelled | superseded (filter)" },
    type: { type: "string", description: `filter by type (${TYPE_ENUM.join("|")})` },
    types: { type: "array", items: { type: "string" }, description: `filter by many types (e.g. task,milestone)` },
    include_deleted: { type: "boolean", description: "include soft-deleted tickets (default: excluded)" },
    all: { type: "boolean", description: "list every session's tickets (instead of one session's)" },
  },
}

export const COMMENT_INPUT = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "number", description: "ticket number" },
    content: {
      type: "string",
      maxLength: 1000,
      description: "short go/no-go note: done / not done / blocked — 1000 chars max",
    },
  },
  required: ["id", "content"],
}

export const STATUS_INPUT = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "number", description: "ticket number" },
    session_id: { type: "string", description: "the ticket's OWNING session id" },
    status: { type: "string", description: "pending | in_progress | completed | cancelled | superseded" },
  },
  required: ["id", "session_id", "status"],
}

export const NONE_INPUT = { type: "object", additionalProperties: false, properties: {} }

export const SESSION_INPUT = NONE_INPUT

// ─── Per-tool descriptions ─────────────────────────────────────────────────

const ADD_DESC = `Create a ticket. The owner is YOUR session id — provided by
the harness for every tool call; there is no owner parameter. todo = the
one-line summary; type = optional, one of ${TYPE_ENUM.join("|")} (default
unknown); md_content = the spec, written ONCE here (the immutable body).
Returns the permanent ticket number N — use it as the todo item number
("N: …").`

const GET_DESC = `Read one ticket: the row (id, created, updated, todo, status, owner session
id, last_actor, md_content) plus its comments, oldest first. Reads are by
ticket number — no session id needed.`

const LIST_DESC = `List tickets. session_id = the session id to query (required — an agent
must know which session it is querying); status filters; type filters by a
single type, types by many (e.g. task,milestone); all=true lists every
session's tickets instead.`

const SESSION_DESC = `Return YOUR current session id — the harness-provided
session id of this call, the id that owns any ticket you create and that
stamps your comments. Use it when you must name your id: to hand to a
delegatee, to query another session's tickets, to adopt.`

const COMMENT_DESC = `Append ONE comment to a ticket: a short go/no-go note — done / not done /
blocked — 1000 chars max. Long reports NEVER go on the ticket (final response
or a gist). Any session may append; the author is your session, stamped
automatically. No session id needed — access is by ticket number.`

const STATUS_DESC = `The ONLY mutation: set a ticket's status
(pending|in_progress|completed|cancelled|superseded). session_id = the
ticket's OWNING session id. Closing the todo item "N: …" does this
automatically; this tool covers the rest. To supersede: set the status and
name the replacement ticket in a comment.`

const RULES_DESC = `The delegatee banner: who you are (DELEGATEE), the immutability law, your
only writes, and the standing subagent rules. A launched subagent's second
call, after ticket_get.`

const HELP_DESC = `The whole ticket contract in one call: the tools and their required
params, the session-id doctrine, statuses, delegation, and the error
envelope. The recovery for a lost agent.`

// ─── The contract text ──────────────────────────────────────────────────────

export function helpText(): string {
  return `ticket — the whole contract (one call to recover it)

A ticket is an IMMUTABLE record with an APPEND-ONLY comment stream; STATUS is
the only field that ever changes. One tool per action — there is no action
string to spell wrongly; each tool's schema declares its required params:

- ticket_add todo="one-line summary" [type=…] [md_content=spec] -> creates
  the ticket under YOUR session id, provided by the harness for every tool
  call — there is no owner parameter to get wrong. Returns the permanent
  ticket number N. type is optional, one of unknown|task|bug|feature|chore|
  milestone (default unknown). The body (md_content) is written ONCE, here —
  never after.
- ticket_session_id -> YOUR current session id (the harness-provided session
  id of this call). Call it when you must name your id — to hand to a
  delegatee, to query another session's tickets, to adopt.
- ticket_get id=N -> the row + its comments (chronological).
- ticket_list session_id=<session id> [status=<status>] [type=<type> |
  types=a,b] [include_deleted=true] -> ONE session's tickets; type filters a
  single type, types many; all=true -> every session's. Soft-deleted tickets
  are hidden unless include_deleted=true. The session id is required — an
  agent must know which session it is querying.
- ticket_comment id=N content="..." -> the ONLY write after creation: a
  SHORT go/no-go note — done / not done / blocked — 1000 chars max. Long
  reports NEVER go on the ticket: detail lives in your final response (or a
  gist). Any session may append (the author is your session, stamped
  automatically).
- ticket_status id=N session_id=<OWNER session id> status=<pending|
  in_progress|completed|cancelled|superseded> -> the ONLY mutation.
  Owner-gated. The todo mirror sets ticket N's status automatically whenever
  the todo item "N: …" changes. Setting superseded marks the old ticket
  soft-deleted (hidden from lists; include_deleted=true reveals it).
- ticket_rules -> the DELEGATEE's banner (its second call, after
  ticket_get).
- ticket_help -> this text.

The session id: session_id IS the opencode session id (ses_…) — one id, no
other. The harness provides it on every tool call (context.sessionID).
- Your session id is the harness-provided session id; ticket_session_id
  returns it. ticket_add fills it in automatically — the owner is always
  YOUR session, so there is no owner parameter to spell wrongly.
- When delegating, NAME the session id the delegatee must use — it uses
  THAT id on ticket_status and ticket_list.
- To find tickets by another session (to adopt):
  ticket_list session_id=<that session id>.
- Access is by ticket number everywhere else: ticket_get id=N,
  ticket_comment id=N. Too simple to get wrong.

WHO DOES WHAT (delegation):
- The DELEGATOR (main agent) creates the ticket — body self-contained before
  launch — and hands the subagent ONLY the ticket number. It owns the session
  id. It does NOT call ticket_rules.
- The DELEGATEE (subagent) first two calls are READS: ticket_get id=N, then
  ticket_rules. It NEVER edits the ticket — there is no rewrite action. It
  needs NO write to start work. It reports via short comments
  (ticket_comment id=N content=...) and, when done, ticket_status with the
  OWNER's session id.
- MODEL LAW: a launch NEVER inherits a default model. Each spawn either
  overrides the model explicitly (provider/modelID — the cheap flash lanes,
  e.g. openai/<flash-model>, deepseek/<flash-model>, kimi/<flash-model>) or
  names a config agent FIXED to one. Expensive models are launched ONLY on
  the user's explicit word, for named work (e.g. mathematics), and the
  spawned session is then monitored. A default spawn is a fault, not a
  shortcut. The law binds delegates too: any agent that spawns further
  agents passes it down.
- The DELEGATOR reviews the diff, runs the tests, commits.

Errors: every failure returns {code, message, corrected_call}. corrected_call
is the COMPLETE call — your received values kept, the missing ones filled
(the REAL owner session id wherever the ticket is known). Re-emit it
verbatim (fill any "<fill: …>" placeholder) and the call succeeds.

Mark-complete vs drop: a subagent MARKS its todo item / the ticket done; only
the ORCHESTRATOR removes todo items. Nothing is ever hard-deleted — soft
delete (superseded) hides a ticket from lists while keeping it in the DB.
Never read the SQLite file directly — the tools are the API.`
}

function rulesText(): string {
  return `WHO YOU ARE: you are the DELEGATEE — a subagent launched by the main agent
(the DELEGATOR), which created the ticket and handed you ONLY its number. The
rules below are for YOU; the delegator does not read them. Your first two
calls: ticket_get id=N (your instructions), then this read (you are doing it
now). THE TICKET IS IMMUTABLE: the body was written once by the delegator
before your launch — there is no rewrite action, and NO write to the ticket
is a prerequisite for starting work: read the ticket, read these rules, then
DO THE WORK. Your only writes are ticket_comment notes — SHORT go/no-go:
done / not done / blocked, 1000 chars max — and, when the work is done,
ticket_status with the OWNER's session id — your launch prompt NAMES it; use
it. Your session id is the harness-provided session id (ticket_session_id
returns it) — the id you were launched under, and the owner id of any ticket
you touch.
Long reports NEVER go on the ticket: put the detail in your final
response to the orchestrator (or a gist). The DELEGATOR reviews the diff,
runs the tests, and commits — you do not.

Subagent (delegee) rules — obey all of them:
- Read the repo's AGENTS.md if it exists and obey it.
- MODEL LAW: no launch inherits a default model — every spawn you make either
  overrides the model explicitly (provider/modelID: the cheap flash lanes,
  e.g. openai/<flash-model>, deepseek/<flash-model>, kimi/<flash-model>) or
  names a config agent FIXED to one; expensive models are launched ONLY on
  the user's explicit word, for named work (e.g. mathematics), and monitored.
  A default spawn is a fault, not a shortcut — pass the law down.
- No commit, no push, no PR creation, no watch/poll of CI.
- Only run tests and \`git add\`.
- No rm/reset/stash — mv to .tmp; no /tmp.
- No issue numbers in committed files, messages, docs, comments.
- EN/CN doc parity for any doc touched.
- Tee all command output to .tmp/clobber_me_NN.txt (incrementing).
- bare-env macOS proof: env -u HOMEBREW_PREFIX -u PKG_CONFIG_PATH.
- AppVeyor checks are orphaned (ignore).
- When extra work is discovered, record it in the ticket (ticket_comment) —
  do not chase it.
- Mark your todo item/ticket done when the work is done (ticket_status with
  the OWNER's session id); the ORCHESTRATOR removes todo items — never you.
  If the same ticket call fails twice with the same error, STOP calling it:
  state the blocker in your final report; never retry a third time. On any
  error, re-emit corrected_call verbatim — it is the complete call.`
}

// ─── Per-tool execute handlers ─────────────────────────────────────────────
// Runtime checks remain as defense in depth: the schema rejects missing
// params at the harness layer when the harness validates; these envelopes
// cover every other path — and keep the contract greppable.

// currentSessionId is the doctrine source of the caller's session id: the
// harness-provided per-call context.sessionID (a required field of the tool
// Context in opencode v2 — verified live on v2.2.5, TUI and headless run).
// The OPENCODE_SESSION_ID env var is deliberately NOT consulted: it is
// shell-child-only, undocumented, and stale under --continue/--fork (issue
// #26). ticket_add uses this, so there is no owner parameter to spell
// wrongly; ticket_session_id surfaces it for the agent.
function currentSessionId(context?: any): string | undefined {
  return context?.sessionID || undefined
}

export async function executeAdd(args: any, context: any): Promise<{ content: string }> {
  const s = getStore()
  const corrected: Record<string, unknown> = {
    todo: args.todo ?? "<fill: one-line summary>",
  }
  if (args.md_content !== undefined) corrected.md_content = args.md_content
  if (args.type !== undefined) corrected.type = args.type
  const jtd = jtdValidateAdd(args)
  if (jtd.length) return jtdFail("ADD", jtd, corrected)
  // JTD passes; empty strings are still missing semantically.
  if (!args.todo) return fail("E_ADD_MISSING_TODO", "ticket_add requires 'todo' (the one-line summary)", corrected)
  if (args.type !== undefined && !TYPE_ENUM.includes(args.type))
    return fail("E_ADD_BAD_TYPE", `ticket_add: 'type' must be one of ${TYPE_ENUM.join("|")}`, corrected)
  const sessionId = currentSessionId(context)
  if (!sessionId) return fail("E_ADD_NO_SESSION_ID", "no session id found — the harness provided no session id for this call; ticket_session_id reports it", corrected)
  try {
    const row = s.add({ todo: args.todo, rollout_id: sessionId, type: args.type, md_content: args.md_content ?? null })
    return ok({ session_id: row.rollout_id, id: row.id, ticket: rowWire(row) })
  } catch (e) {
    return fail("E_ADD_FAILED", (e as Error).message, corrected)
  }
}

export async function executeSession(args: any = {}, context?: any): Promise<{ content: string }> {
  const jtd = jtdValidateNone(args)
  if (jtd.length) return jtdFail("SESSION", jtd, {})
  const sessionId = currentSessionId(context)
  if (!sessionId) return fail("E_SESSION_NO_ID", "no session id found — the harness provided no session id for this call", {})
  return ok({ session_id: sessionId })
}

export async function executeGet(args: any, context: any): Promise<{ content: string }> {
  const s = getStore()
  const corrected = { id: args.id ?? "<fill: ticket number>" }
  const jtd = jtdValidateGet(args)
  if (jtd.length) return jtdFail("GET", jtd, corrected)
  const row = s.get(args.id)
  if (!row) return fail("E_NO_TICKET", `no ticket with number ${args.id}`, corrected)
  const comments = s.getComments(args.id)
  const rendered = comments.length
    ? `${JSON.stringify(rowWire(row), null, 2)}\n\n--- comments (chronological) ---\n${comments
        .map((c) => `[${c.created_at}] ${c.content}`)
        .join("\n")}`
    : JSON.stringify(rowWire(row), null, 2)
  return { content: rendered }
}

export async function executeList(args: any, context: any): Promise<{ content: string }> {
  const s = getStore()
  const corrected = { session_id: args.session_id ?? "<fill: the session id to query>", all: true }
  const jtd = jtdValidateList(args)
  if (jtd.length) return jtdFail("LIST", jtd, corrected)
  if (!args.session_id && !args.all)
    return fail(
      "E_LIST_MISSING_SESSION_ID",
      "ticket_list requires 'session_id' (the session id to query) — or all=true for every session's tickets",
      corrected,
    )
  try {
    return ok(s.list({ status: args.status, rollout_id: args.session_id, type: args.type, types: args.types, includeDeleted: args.include_deleted, all: args.all }).map(rowWire))
  } catch (e) {
    return fail("E_LIST_FAILED", (e as Error).message, { session_id: args.session_id ?? "<session id>", all: args.all })
  }
}

export async function executeComment(args: any, context: any): Promise<{ content: string }> {
  const s = getStore()
  const corrected = {
    id: args.id ?? "<fill: ticket number>",
    content: args.content ?? "<fill: done / not done / blocked>",
  }
  const jtd = jtdValidateComment(args)
  if (jtd.length) return jtdFail("COMMENT", jtd, corrected)
  if (!args.content) return fail("E_COMMENT_MISSING_CONTENT", "ticket_comment requires 'content' — a short go/no-go note", corrected)
  if (String(args.content).length > 1000)
    return fail(
      "E_COMMENT_TOO_LONG",
      "a comment is a short go/no-go note — done / not done / blocked (1000 chars max). Long reports never go on the ticket: put the detail in your final response (or a gist)",
      { id: args.id, content: "<fill: short note>" },
    )
  try {
    const c = s.appendComment(args.id, args.content, context?.sessionID ?? null)
    return ok(commentWire(c))
  } catch (e) {
    return fail("E_NO_TICKET", (e as Error).message.replace("appendComment: ", "ticket_comment: "), corrected)
  }
}

export async function executeStatus(args: any, context: any): Promise<{ content: string }> {
  const s = getStore()
  const callerSession = context?.sessionID
  const jtd = jtdValidateStatus(args)
  if (jtd.length) {
    // corrected_call self-heals: when the ticket is known, the REAL owner
    // session id is filled in, and the status is a LEGAL value — so a
    // verbatim re-emit succeeds (issue #18 acceptance).
    const row = typeof args?.id === "number" ? s.get(args.id) : undefined
    const statusLegal = typeof args?.status === "string" && STATUS_ENUM.includes(args.status)
    const corrected = row
      ? { id: row.id, session_id: row.rollout_id, status: statusLegal ? args.status : "pending" }
      : {
          id: args?.id ?? "<fill: ticket number>",
          session_id: args?.session_id ?? "<the ticket's owner session id>",
          status: statusLegal ? args.status : "pending",
        }
    return jtdFail("STATUS", jtd, corrected)
  }
  const row = s.get(args.id)
  if (!row) return fail("E_NO_TICKET", `no ticket with number ${args.id}`, { id: args.id })
  const corrected = { id: row.id, session_id: row.rollout_id, status: args.status }
  // JTD passed, but an empty-string session_id is still missing semantically.
  if (!args.session_id)
    return fail("E_STATUS_MISSING_SESSION_ID", `ticket_status requires 'session_id' — this ticket's owner session id is "${row.rollout_id}"`, corrected)
  try {
    const updated = s.setStatus(args.id, { rollout_id: args.session_id, status: args.status, last_actor: callerSession ?? null })
    if (!updated) return fail("E_NO_TICKET", `no ticket with number ${args.id}`, corrected)
    return ok(rowWire(updated))
  } catch (e) {
    const msg = (e as Error).message
    if (msg.includes("status must be one of"))
      return fail("E_STATUS_BAD_STATUS", msg, { ...corrected, status: "pending" })
    if (msg.includes("refused"))
      return fail("E_STATUS_REFUSED", msg + ` — the owner session id is "${row.rollout_id}"`, corrected)
    return fail("E_STATUS_FAILED", msg, corrected)
  }
}

export async function executeRules(args: any = {}): Promise<{ content: string }> {
  const jtd = jtdValidateNone(args)
  if (jtd.length) return jtdFail("RULES", jtd, {})
  return { content: rulesText() }
}

export async function executeHelp(args: any = {}): Promise<{ content: string }> {
  const jtd = jtdValidateNone(args)
  if (jtd.length) return jtdFail("HELP", jtd, {})
  return { content: helpText() }
}

export default {
  id: "ticket",
  setup: async (ctx) => {
    await ctx.tool.transform((tools) => {
      tools.add({ name: "ticket_add", options: { codemode: false }, description: ADD_DESC, input: ADD_INPUT, execute: (a: any, c: any) => executeAdd(a, c) })
      tools.add({ name: "ticket_session_id", options: { codemode: false }, description: SESSION_DESC, input: SESSION_INPUT, execute: (a: any, c: any) => executeSession(a, c) })
      tools.add({ name: "ticket_get", options: { codemode: false }, description: GET_DESC, input: GET_INPUT, execute: (a: any, c: any) => executeGet(a, c) })
      tools.add({ name: "ticket_list", options: { codemode: false }, description: LIST_DESC, input: LIST_INPUT, execute: (a: any, c: any) => executeList(a, c) })
      tools.add({ name: "ticket_comment", options: { codemode: false }, description: COMMENT_DESC, input: COMMENT_INPUT, execute: (a: any, c: any) => executeComment(a, c) })
      tools.add({ name: "ticket_status", options: { codemode: false }, description: STATUS_DESC, input: STATUS_INPUT, execute: (a: any, c: any) => executeStatus(a, c) })
      tools.add({ name: "ticket_rules", options: { codemode: false }, description: RULES_DESC, input: NONE_INPUT, execute: () => executeRules() })
      tools.add({ name: "ticket_help", options: { codemode: false }, description: HELP_DESC, input: NONE_INPUT, execute: () => executeHelp() })
    })
    // Every todowrite flush mechanically mirrors item statuses onto ticket
    // rows: an item "N: …" carries the ticket number N, and its status is
    // written to ticket N. Closing the todo item IS closing the ticket. Scoped
    // to the flushing session. Never let a sync failure break the flush.
    await ctx.tool.hook("execute.before", async (event: any) => {
      if (event.tool !== "todowrite") return
      try {
        const todos = Array.isArray(event.input) ? event.input : Array.isArray(event.input?.todos) ? event.input.todos : []
        if (todos.length && event.sessionID) getStore().syncStatuses(todos, event.sessionID)
      } catch {
        // the ticket store must never break the todo list's flush
      }
    })
  },
}
