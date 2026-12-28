/**
 * VestLaunch MCP — HTTP (Streamable) transport for Vercel.
 *
 * SELF-CONTAINED on purpose: this file imports ONLY the MCP SDK and node:http,
 * with no relative imports into ../src or ../dist. That keeps Vercel from
 * auto-detecting the repo's stdio entry point (src/index.ts) as a root server
 * and lets it deploy this as a normal /api serverless function. The repo's
 * stdio MCP (src/*, dist/*) is unchanged and still used by local clients.
 *
 * Mirrors the stdio server's behavior: loads the CRM tool manifest from
 * /api/v1/me, registers each capability as an MCP tool (read-only unless
 * VESTLAUNCH_ENABLE_WRITES=true — left off here), and proxies tool calls to
 * the CRM /api/v1/* surface with the agent's Bearer key.
 *
 * SMART TOOLS (D13 — thin agent, smart tools): also registers synthetic
 * aggregation tools that return small computed answers instead of raw rows:
 *   - `count_landlord_leads` — four landlord-lead window counts. Tries the
 *     native CRM endpoint /api/v1/analytics/lead-counts first (cheap, computed
 *     server-side) and falls back to full pagination if not deployed.
 *   - `get_ffl_occupancy` — FFL portfolio occupancy (total_doors / occupied /
 *     vacant / occupancy_pct), with the zDUMMY accounting shells + the 1201
 *     Fannin office EXCLUDED. Reads the native endpoint
 *     /api/v1/analytics/ffl-portfolio (no fallback — that endpoint is the only
 *     source that can see property names to exclude dummies). READ-ONLY.
 *
 * Per-agent scoping: append `?tools=a,b,c` to the MCP URL to expose ONLY those
 * tools to a connecting agent (default = all). Lets a single-purpose agent see
 * just the tool it needs. (NOTE: if the credential vault binds the Bearer to the
 * exact base URL, confirm it still injects with a query string before relying on
 * this for a scheduled agent.)
 *
 * Safe-write scaffold (D13): writes are OFF unless VESTLAUNCH_ENABLE_WRITES=true.
 * An optional VESTLAUNCH_WRITE_ALLOWLIST (comma-separated tool names) restricts
 * writes to exactly those tools — least privilege for any future "acting" agent.
 *
 * DELETE-method tools are exposed one name at a time, never as a class: only
 * tools listed in VESTLAUNCH_DELETE_ALLOWLIST are registered. Default is
 * `delete_contact` — enough to clear the test records the intake endpoints
 * create, and nothing that can drop a workspace, pipeline, campaign or API key.
 * Set the var to `none` to hide every DELETE again. Deletes are still writes,
 * so the write gates above apply on top.
 *
 * Auth (three modes, decided by the Bearer token each request carries):
 *   1. SIGN-IN / OAuth (preferred for humans in Claude Desktop): the client has
 *      no field to paste a key. It follows the OAuth 2.1 discovery handshake —
 *      on a 401 it reads our `WWW-Authenticate: Bearer resource_metadata="…"`
 *      header, fetches /.well-known/oauth-protected-resource, logs the person in
 *      against WorkOS AuthKit, and returns with a real WorkOS access token. We
 *      VERIFY that token against AuthKit's JWKS (jose), read the person's email,
 *      then map it to their CRM `ffl_live_` key via MCP_USER_KEY_MAP. The CRM key
 *      never leaves the server; each person acts as themselves in the CRM.
 *   2. PER-USER CRM API KEY: connect with your own CRM key (`ffl_live_...`,
 *      minted in CRM Settings -> API Keys) as the Bearer token. The key is
 *      proxied straight to the CRM, which validates it and returns ONLY the
 *      tools its scopes allow — revoke the key in the CRM and MCP access dies
 *      instantly. Writes are governed by the key's scopes (server-side), so
 *      VESTLAUNCH_ENABLE_WRITES does not apply; DELETE-method tools follow the
 *      delete allowlist below.
 *   3. LEGACY shared token (MCP_BEARER_TOKEN): behaves exactly as before —
 *      uses the env VESTLAUNCH_API_KEY, writes gated by
 *      VESTLAUNCH_ENABLE_WRITES + VESTLAUNCH_WRITE_ALLOWLIST. Kept for
 *      existing agents; migrate them to per-user keys over time.
 *
 * The OAuth authorization server (login/consent/token issuance) is WorkOS
 * AuthKit — we do NOT hand-build auth. This file is the OAuth *resource server*:
 * it only verifies tokens and maps identity -> CRM key. See docs/OAUTH-SETUP.md.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { readAccessToken } from "./_oauth";
import { reportWorkComplete, WORK_COMPLETE_PREFIX } from "./workforce-hub";
import {
  APPFOLIO_ENTRY_TOOLS,
  APPFOLIO_ENTRY_TOOL_NAMES,
  appfolioEntryToolsEnabled,
  callAppfolioEntryTool,
} from "./appfolio-entry-tools";

/** The CRM scope a caller's OWN key must carry to see/call the AppFolio
 *  entry-agent tools (they proxy a privileged token — env-present alone is
 *  NOT authorization; adversarial-review fix). */
const APPFOLIO_ENTRY_REQUIRED_SCOPE = "agent:write";

export const config = { maxDuration: 60 };

/** CRM API keys minted in Settings -> API Keys always start with this. */
const CRM_KEY_PREFIX = "ffl_live_";

/** Class of the credential presented to /api/mcp. Never a secret, prefix, or hash. */
export const MCP_CREDENTIAL_CLASSES = ["shared_bearer", "crm_key", "oauth", "rejected"] as const;
export type McpCredentialClass = (typeof MCP_CREDENTIAL_CLASSES)[number];

export function classifyPresentedCredential(input: {
  bearer: string;
  legacyToken: string;
  crmKeyPrefix: string;
  oauthUnwrapped: boolean;
}): McpCredentialClass {
  if (input.legacyToken && input.bearer === input.legacyToken) return "shared_bearer";
  if (input.bearer.startsWith(input.crmKeyPrefix)) return "crm_key";
  if (input.oauthUnwrapped) return "oauth";
  return "rejected";
}

export function mcpCredentialClassLine(kind: McpCredentialClass): string {
  return `mcp_credential_class=${kind}\n`;
}

function logMcpCredentialClass(kind: McpCredentialClass): void {
  process.stdout.write(mcpCredentialClassLine(kind));
}

// ───────────────────────── config ─────────────────────────
type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE" | "PUT";

interface Cfg {
  baseUrl: string;
  apiKey: string;
  enableWrites: boolean;
  timeoutMs: number;
  writeAllowlist: Set<string> | null;
  /** DELETE tools permitted by name. Empty set = no deletes exposed. */
  deleteAllowlist: Set<string>;
}

// DELETE tools are opt-in by name, in both auth modes. "none" exposes nothing.
function parseDeleteAllowlist(): Set<string> {
  const raw = (process.env.VESTLAUNCH_DELETE_ALLOWLIST ?? "delete_contact").trim();
  if (raw.toLowerCase() === "none") return new Set<string>();
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

function loadCfg(perUserApiKey?: string): Cfg {
  const baseUrl = (process.env.VESTLAUNCH_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!baseUrl) throw new Error("Missing env: VESTLAUNCH_BASE_URL");
  const t = Number.parseInt(process.env.VESTLAUNCH_TIMEOUT_MS ?? "", 10);
  const timeoutMs = Number.isFinite(t) && t > 0 ? t : 30_000;

  if (perUserApiKey) {
    // Per-user mode: the connecting user's own CRM key. The CRM enforces the
    // key's scopes server-side (and the blast guardrail is server-enforced),
    // so writes are allowed here and scoping comes from /api/v1/me.
    return {
      baseUrl,
      apiKey: perUserApiKey,
      enableWrites: true,
      timeoutMs,
      writeAllowlist: null,
      deleteAllowlist: parseDeleteAllowlist(),
    };
  }

  // Legacy mode: shared env key, writes gated by env flags (unchanged).
  const apiKey = (process.env.VESTLAUNCH_API_KEY ?? "").trim();
  if (!apiKey) throw new Error("Missing env: VESTLAUNCH_API_KEY");
  const allowRaw = (process.env.VESTLAUNCH_WRITE_ALLOWLIST ?? "").trim();
  const writeAllowlist = allowRaw
    ? new Set(allowRaw.split(",").map((s) => s.trim()).filter(Boolean))
    : null;
  return {
    baseUrl,
    apiKey,
    enableWrites: (process.env.VESTLAUNCH_ENABLE_WRITES ?? "").trim().toLowerCase() === "true",
    timeoutMs,
    writeAllowlist,
    deleteAllowlist: parseDeleteAllowlist(),
  };
}

// ───────────────────────── CRM client ─────────────────────────
type ApiResp<T = unknown> =
  | ({ success: true; data: T } & Record<string, unknown>)
  | { success: false; error: string; statusCode: number };

async function crmRequest<T = unknown>(
  cfg: Cfg,
  method: HttpMethod,
  path: string,
  query?: Record<string, unknown>,
  body?: unknown,
): Promise<ApiResp<T>> {
  const trimmed = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${cfg.baseUrl}${trimmed}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "vestlaunch-mcp-http/0.1.0",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json: unknown = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { error: text };
      }
    }
    if (!res.ok) {
      const err =
        json && typeof json === "object" && typeof (json as Record<string, unknown>).error === "string"
          ? ((json as Record<string, unknown>).error as string)
          : `HTTP ${res.status} ${res.statusText}`;
      return { success: false, error: err, statusCode: res.status };
    }
    const b = (json ?? {}) as Record<string, unknown>;
    const meta = (b.meta && typeof b.meta === "object" ? b.meta : {}) as Record<string, unknown>;
    return { success: true, data: (b.data === undefined ? null : b.data) as T, ...meta };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err), statusCode: 0 };
  } finally {
    clearTimeout(timer);
  }
}

// ───────────────────────── manifest + tools ─────────────────────────
interface ManifestTool {
  name: string;
  method: HttpMethod;
  path: string;
  scope: string;
  description: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: boolean;
  };
  meta: { method: HttpMethod; pathTemplate: string; isWrite: boolean; flat: boolean };
}

const WRITE_METHODS: ReadonlyArray<HttpMethod> = ["POST", "PATCH", "PUT", "DELETE"];
const PARAM_PATTERN = /:([a-zA-Z_][a-zA-Z0-9_]*)/g;

function pathParams(path: string): string[] {
  const out: string[] = [];
  for (const m of path.matchAll(PARAM_PATTERN)) if (m[1]) out.push(m[1]);
  return out;
}
function substitute(path: string, params: Record<string, string>): string {
  return path.replace(PARAM_PATTERN, (_, k: string) => {
    const v = params[k];
    if (v === undefined || v === "") throw new Error(`Missing required path parameter: ${k}`);
    return encodeURIComponent(v);
  });
}
function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function hasScope(required: string, available: ReadonlyArray<string>): boolean {
  return required === "*" || available.includes("*") || available.includes(required);
}

function buildToolDef(
  tool: ManifestTool,
  cfg: Cfg,
  scopes: ReadonlyArray<string>,
): ToolDef | null {
  const isWrite = WRITE_METHODS.includes(tool.method);
  if (isWrite) {
    if (!cfg.enableWrites) return null;
    // Safe-write scaffold: DELETEs are exposed one name at a time, never as a
    // class. Anything absent from the delete allowlist stays hidden.
    if (tool.method === "DELETE" && !cfg.deleteAllowlist.has(tool.name)) return null;
    // If an allowlist is configured, only expose explicitly-named write tools.
    if (cfg.writeAllowlist && !cfg.writeAllowlist.has(tool.name)) return null;
  }
  if (!hasScope(tool.scope, scopes)) return null;
  const desc = `${isWrite ? "[WRITE] " : ""}${tool.description} (${tool.method} ${tool.path}, scope: ${tool.scope})`;
  const schema = tool.inputSchema;
  if (schema && isObj(schema.properties) && Object.keys(schema.properties).length > 0) {
    const req = Array.isArray(schema.required) ? schema.required : [];
    return {
      name: tool.name,
      description: desc,
      inputSchema: {
        type: "object",
        properties: schema.properties,
        required: req.length > 0 ? req : undefined,
        additionalProperties: schema.additionalProperties === true,
      },
      meta: { method: tool.method, pathTemplate: tool.path, isWrite, flat: true },
    };
  }
  const params = pathParams(tool.path);
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of params) {
    properties[p] = { type: "string", description: `Path parameter (${p}).` };
    required.push(p);
  }
  if (tool.method === "GET") {
    properties.query = {
      type: "object",
      description: "Optional query-string parameters (limit, offset, search, etc.).",
      additionalProperties: { type: ["string", "number", "boolean", "null"] },
    };
  } else {
    properties.body = { type: "object", description: "Request body sent as JSON.", additionalProperties: true };
  }
  return {
    name: tool.name,
    description: desc,
    inputSchema: {
      type: "object",
      properties,
      required: required.length > 0 ? required : undefined,
      additionalProperties: false,
    },
    meta: { method: tool.method, pathTemplate: tool.path, isWrite, flat: false },
  };
}

async function executeTool(cfg: Cfg, def: ToolDef, raw: Record<string, unknown>): Promise<unknown> {
  const params = pathParams(def.meta.pathTemplate);
  const pv: Record<string, string> = {};
  for (const p of params) {
    const v = raw[p];
    if (typeof v !== "string" || v.length === 0) throw new Error(`Missing or invalid path parameter: ${p}`);
    pv[p] = v;
  }
  const path = substitute(def.meta.pathTemplate, pv);
  let query: Record<string, unknown> | undefined;
  let body: unknown;
  if (def.meta.flat) {
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (params.includes(k) || v === undefined) continue;
      rest[k] = v;
    }
    if (def.meta.method === "GET") query = rest;
    else body = rest;
  } else {
    query = def.meta.method === "GET" && isObj(raw.query) ? raw.query : undefined;
    body = def.meta.method !== "GET" && isObj(raw.body) ? raw.body : undefined;
  }
  return crmRequest(cfg, def.meta.method, path, query, body);
}

// ───────────────────────── SMART TOOL: count_landlord_leads ─────────────────────────
// Thin-agent / smart-tools (D13). Returns just the four window counts. Tries the native
// CRM endpoint /api/v1/analytics/lead-counts first (cheap, server-side); falls back to
// full pagination + in-function bucketing if that endpoint isn't deployed (404) or errors.
// READ-ONLY. Week window = Sunday–Saturday (Mo, 2026-06-02).
const COUNT_TOOL_NAME = "count_landlord_leads";
const COUNT_TOOL_DESC =
  "Smart server-side aggregation: returns the count of NEW VALID landlord leads for four " +
  "windows in America/Chicago. LOCKED valid-lead definition: pipeline.name == 'Landlord Leads', " +
  "createdAt in window, EXCLUDING stage DOESNT_QUALIFY and test contacts whose " +
  "primaryContact.email ends in @flatfeelandlord.com / @hashemre.com / @example.com / " +
  "@example.org (gmail plus-addressing kept). Windows: This Week = Sunday-Saturday; This Month " +
  "= month-to-date; Last Month = previous full calendar month; Quarter = current calendar " +
  "quarter-to-date. Returns { this_week, this_month, last_month, quarter, total_pulled, " +
  "doesnt_qualify, as_of, window_bounds, source }. Optional 'as_of' (YYYY-MM-DD). Read-only.";
const COUNT_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    as_of: {
      type: "string",
      description:
        "Optional reference date YYYY-MM-DD (America/Chicago). Windows computed as of the end " +
        "of that day. Defaults to the current time.",
    },
  },
  additionalProperties: false,
};

const LANDLORD_PIPELINE_NAME = "Landlord Leads";
const DISQUALIFIED_STAGE = "DOESNT_QUALIFY";
const TEST_EMAIL_SUFFIXES = ["@flatfeelandlord.com", "@hashemre.com", "@example.com", "@example.org"];
const CT_TZ = "America/Chicago";
// Week runs Sunday–Saturday (Mo, 2026-06-02). Sun=0 .. Sat=6.
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

interface CtParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
}
function ctParts(d: Date): CtParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CT_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(d);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    weekday: WD[get("weekday")] ?? 0,
  };
}
const pad2 = (n: number): string => String(n).padStart(2, "0");
const dateNum = (p: { year: number; month: number; day: number }): number =>
  p.year * 10000 + p.month * 100 + p.day;

async function countViaNativeEndpoint(cfg: Cfg, asOf: string): Promise<Record<string, unknown> | null> {
  const query: Record<string, unknown> = {};
  if (asOf) query.as_of = asOf;
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/lead-counts", query);
  if (!resp.success) return null; // 404 (not deployed yet) or error → caller falls back
  const d = resp.data;
  if (!d || typeof d !== "object") return null;
  const o = d as Record<string, unknown>;
  if (typeof o.this_week !== "number") return null; // unexpected shape → fall back
  return {
    this_week: o.this_week,
    this_month: o.this_month,
    last_month: o.last_month,
    quarter: o.quarter,
    total_pulled: o.total_opportunities ?? o.total_pulled ?? null,
    doesnt_qualify: o.doesnt_qualify ?? null,
    as_of: o.as_of,
    window_bounds: o.window_bounds,
    source: "native:/api/v1/analytics/lead-counts",
  };
}

async function countViaPagination(cfg: Cfg, asOf: string): Promise<Record<string, unknown>> {
  let refDate: Date;
  if (/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    refDate = new Date(`${asOf}T12:00:00Z`);
  } else {
    refDate = new Date();
  }
  const ref = ctParts(refDate);
  const refNum = dateNum(ref);
  const refNoonUtc = new Date(`${ref.year}-${pad2(ref.month)}-${pad2(ref.day)}T12:00:00Z`);
  const weekStartDate = new Date(refNoonUtc.getTime() - ref.weekday * 86_400_000);
  const weekStart = ctParts(weekStartDate);
  const weekStartNum = dateNum(weekStart);
  const lmYear = ref.month === 1 ? ref.year - 1 : ref.year;
  const lmMonth = ref.month === 1 ? 12 : ref.month - 1;
  const quarterStartMonth = Math.floor((ref.month - 1) / 3) * 3 + 1;

  const limit = 100;
  const batch = 8;
  const all: any[] = [];
  let base = 0;
  let done = false;
  let guard = 0;
  while (!done && guard < 2000) {
    const offsets = Array.from({ length: batch }, (_, i) => base + i * limit);
    const results = await Promise.all(
      offsets.map((off) => crmRequest<any[]>(cfg, "GET", "/api/v1/opportunities", { limit, offset: off })),
    );
    for (let i = 0; i < results.length; i++) {
      const resp = results[i]!;
      if (!resp.success) {
        throw new Error(
          `opportunities fetch failed at offset ${offsets[i]} (HTTP ${resp.statusCode}): ${resp.error}`,
        );
      }
      const rows = Array.isArray(resp.data) ? resp.data : [];
      all.push(...rows);
      if (rows.length < limit) done = true;
    }
    base += batch * limit;
    guard++;
  }

  let this_week = 0;
  let this_month = 0;
  let last_month = 0;
  let quarter = 0;
  let doesnt_qualify = 0;

  for (const o of all) {
    if (o?.pipeline?.name !== LANDLORD_PIPELINE_NAME) continue;
    if (o?.stage === DISQUALIFIED_STAGE) {
      doesnt_qualify++;
      continue;
    }
    const email = String(o?.primaryContact?.email ?? "").trim().toLowerCase();
    if (TEST_EMAIL_SUFFIXES.some((s) => email.endsWith(s))) continue;
    const createdRaw = o?.createdAt;
    if (typeof createdRaw !== "string") continue;
    const cd = new Date(createdRaw);
    if (Number.isNaN(cd.getTime())) continue;
    const c = ctParts(cd);
    const cNum = dateNum(c);
    if (cNum > refNum) continue;
    if (cNum >= weekStartNum) this_week++;
    if (c.year === ref.year && c.month === ref.month) this_month++;
    if (c.year === lmYear && c.month === lmMonth) last_month++;
    if (c.year === ref.year && c.month >= quarterStartMonth && c.month <= ref.month) quarter++;
  }

  return {
    this_week,
    this_month,
    last_month,
    quarter,
    total_pulled: all.length,
    doesnt_qualify,
    as_of: `${ref.year}-${pad2(ref.month)}-${pad2(ref.day)}`,
    window_bounds: {
      timezone: CT_TZ,
      week: "Sunday–Saturday",
      this_week_start: `${weekStart.year}-${pad2(weekStart.month)}-${pad2(weekStart.day)}`,
      this_month: `${ref.year}-${pad2(ref.month)}`,
      last_month: `${lmYear}-${pad2(lmMonth)}`,
      quarter_start_month: `${ref.year}-${pad2(quarterStartMonth)}`,
    },
    source: "fallback:pagination",
  };
}

async function countLandlordLeads(cfg: Cfg, args: Record<string, unknown>): Promise<unknown> {
  const asOf = typeof args.as_of === "string" ? args.as_of.trim() : "";
  const native = await countViaNativeEndpoint(cfg, asOf);
  if (native) return native;
  return countViaPagination(cfg, asOf);
}

// ───────────────────────── SMART TOOL: get_ffl_occupancy ─────────────────────────
// Thin-agent / smart-tools (D13). Returns FFL portfolio occupancy computed server-side
// from the AppFolio rent roll, with the zDUMMY accounting shells + the 1201 Fannin office
// EXCLUDED. Reads the native CRM endpoint /api/v1/analytics/ffl-portfolio — there is NO
// pagination fallback because only that endpoint can see property names to drop dummies.
// READ-ONLY.
const FFL_OCC_TOOL_NAME = "get_ffl_occupancy";
const FFL_OCC_TOOL_DESC =
  "Smart server-side aggregation: returns FFL portfolio occupancy with dummy accounts EXCLUDED. " +
  "Drops any property whose name matches /zdummy/i (the 'zDUMMY <STATE>-Flat Fee Landlord, LLC.' " +
  "accounting shells) and the 1201 Fannin office; every other unit is a real FFL door. Occupied = " +
  "unit status not matching /vacant/i. Returns { total_doors, occupied, vacant, occupancy_pct, " +
  "excluded_dummy_units, raw_total_units, excluded_properties, status_breakdown, as_of, source }. " +
  "Also doors_added_this_month (K4: managed doors added to AppFolio this month; null => " +
  "leave K4 blank; informational, never changes I4/J4). Mo 2026-11-24: total_doors (G4) = real " +
  "homes under management only (no dummy, no leasing-only); net_doors_this_month (I4) = growth of " +
  "managed homes since the start of the 1st (can be negative); net_doors_incl_listing_only (J4) = " +
  "the same incl. leasing-only. Any null => leave that cell (and B4/F4/H4 when total_doors is null) BLANK. " +
  "Source = AppFolio rent_roll via /api/v1/analytics/ffl-portfolio. No arguments. Read-only.";
const FFL_OCC_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getFflOccupancy(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-portfolio");
  if (!resp.success) {
    throw new Error(
      `ffl-portfolio endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/ffl-portfolio (ffl-crm PR #527) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  const d = resp.data;
  // 2026-11-24: total_doors is null (=> leave G4/B4/F4/H4 BLANK) when leasing-only homes
  // could not be identified this run; only a missing or non-numeric non-null value is a bad shape.
  const td = d && typeof d === "object" ? (d as Record<string, unknown>).total_doors : undefined;
  if (!d || typeof d !== "object" || !(typeof td === "number" || td === null)) {
    throw new Error("ffl-portfolio endpoint returned an unexpected shape (total_doors must be a number or null).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-portfolio" };
}


// --- SMART TOOL: get_ffl_guest_cards ---
// Phone -> prospect-name lookup against the AppFolio guest_cards report, via the
// native CRM endpoint /api/v1/analytics/guest-card-lookup (ffl-crm, 2026-08-16).
// Built for the caller-name-fill workforce agent: resolve phone-only or CNAM-junk
// leads ("Wireless Caller", city-state caller-ID strings) to real prospect names.
// READ-ONLY.
const FFL_GUESTCARD_TOOL_NAME = "get_ffl_guest_cards";
const FFL_GUESTCARD_TOOL_DESC =
  "Phone -> prospect-name lookup against the AppFolio guest_cards report (leasing CRM). " +
  "Pass 1-25 phone numbers in any formatting; matching is digits-only (leading US '1' dropped, " +
  "last-10-digit exact, no fuzz). Returns per queried phone ALL matching guest cards newest-first " +
  "({ name, phone_number, email_address, received, status, property, source, lead_type, " +
  "guest_card_id }) plus unmatched and invalid lists. Multiple cards on one phone = ambiguous; " +
  "the caller decides. Requires ffl-crm GET /api/v1/analytics/guest-card-lookup deployed and the " +
  "Bearer key to have scope properties:read (or *). Read-only.";
const FFL_GUESTCARD_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    phones: {
      type: "array" as const,
      items: { type: "string" as const },
      minItems: 1,
      maxItems: 25,
      description: "Phone numbers to look up (any formatting; digits are extracted server-side).",
    },
  },
  required: ["phones"],
  additionalProperties: false,
};

async function getFflGuestCards(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const phones = Array.isArray(rawArgs.phones)
    ? (rawArgs.phones as unknown[]).filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  if (phones.length === 0) throw new Error("phones must be a non-empty array of strings (1-25).");
  if (phones.length > 25) throw new Error(`Too many phones (${phones.length}) - max 25 per call.`);
  const qs = encodeURIComponent(phones.join(","));
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", `/api/v1/analytics/guest-card-lookup?phones=${qs}`);
  if (!resp.success) {
    throw new Error(
      `guest-card-lookup endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/guest-card-lookup (ffl-crm) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  return { ...(resp.data as Record<string, unknown>), source: "native:/api/v1/analytics/guest-card-lookup" };
}

// ───────────────────────── server bootstrap ─────────────────────────
// --- SMART TOOL: get_ffl_renewals ---
// Thin-agent / smart-tools (D13). Returns FFL lease-renewal metrics (Company Numbers
// row 9, B9-F9) computed server-side from AppFolio, dummy accounts EXCLUDED. Reads the
// native CRM endpoint /api/v1/analytics/ffl-renewals - no fallback (only that endpoint
// can see property names to drop dummies and stitch lease_expiration_detail + lease_history).
// READ-ONLY.
const FFL_REN_TOOL_NAME = "get_ffl_renewals";
const FFL_REN_TOOL_DESC =
  "Smart server-side aggregation: returns FFL lease-renewal metrics for Company Numbers " +
  "row 9 (B9-F9), dummy accounts EXCLUDED (/zdummy/i + 1201 Fannin). Computed from AppFolio " +
  "rent_roll + lease_expiration_detail + lease_history. LEAN by default — returns exactly what " +
  "the sheet needs: { this_month_expiring (B9), this_month_expiring_detail (for H28/H29), " +
  "pending_signature (C9), signed_renewals_this_month (D9), eligible_label (E9, e.g. " +
  "'Jun(2) - Jul(1) - Aug(8)'), renewal_pct_90d (F9; null => leave F9 BLANK, never guess), " +
  "f9_sheet_error, window, cells, as_of, source }. Pass verbose=true ONLY when a human is " +
  "debugging — it adds the full component/diagnostic breakdown (large). today = America/Chicago, " +
  "+90 strict. Source = /api/v1/analytics/ffl-renewals. Read-only.";
const FFL_REN_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    verbose: {
      type: "boolean" as const,
      description:
        "Default false (lean: cell values + gates only). true = full diagnostic payload (large; for human debugging, not daily runs).",
    },
  },
  additionalProperties: false,
};

async function getFflRenewals(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-renewals");
  if (!resp.success) {
    throw new Error(
      `ffl-renewals endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/ffl-renewals (ffl-crm PR #540) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).this_month_expiring !== "number") {
    throw new Error("ffl-renewals endpoint returned an unexpected shape (no numeric this_month_expiring).");
  }
  const full = d as Record<string, unknown>;
  if (rawArgs.verbose === true) {
    return { ...full, source: "native:/api/v1/analytics/ffl-renewals" };
  }
  // LEAN projection (2026-08-31): the full payload (renewal_pct_components,
  // eligible_buckets, definition, excluded_properties, ...) grows through the
  // month and was implicated in the 8/30-8/31 morning sessions dying before
  // rows 9/14 were written. The agent needs cell values + gate signals only.
  const components = (full.renewal_pct_components ?? {}) as Record<string, unknown>;
  return {
    this_month_expiring: full.this_month_expiring,
    this_month_expiring_detail: full.this_month_expiring_detail,
    month_to_month_count: full.month_to_month_count,
    pending_signature: full.pending_signature,
    signed_renewals_this_month: full.signed_renewals_this_month,
    eligible_total: full.eligible_total,
    eligible_label: full.eligible_label,
    renewal_pct_90d: full.renewal_pct_90d,
    f9_sheet_error: components.sheet_error ?? null,
    f9_rule: "renewal_pct_90d null => leave F9 BLANK, never guess",
    window: full.window,
    cells: full.cells,
    as_of: full.as_of,
    verbose_hint: "pass verbose=true for the full component/diagnostic breakdown",
    source: "native:/api/v1/analytics/ffl-renewals",
  };
}

// --- SMART TOOL: get_ffl_leadsimple_placement ---
// LeadSimple -> VestLaunch move, dry run (Mo, 2026-11-28). Reads the native CRM endpoint
// /api/v1/analytics/ffl-leadsimple-placement. READ-ONLY: the run only reads LeadSimple,
// AppFolio and VestLaunch; it imports and writes nothing.
const FFL_PLACEMENT_TOOL_NAME = "get_ffl_leadsimple_placement";
const FFL_PLACEMENT_TOOL_DESC =
  "FFL only, read only. Dry run of moving open LeadSimple items into VestLaunch: every open item of " +
  "processes 01, 02, 03, 04, 05, 08, 09 and 12 crossed with AppFolio (source of truth), with the " +
  "VestLaunch stage it should land in, the facts behind it (each naming its source), whether to import, " +
  "skip (done in AppFolio or already open in VestLaunch) or ask a person, and the AppFolio fixes where " +
  "LeadSimple holds the newer fact. A run takes minutes: pass refresh=true to start one, then call again " +
  "without it to read the latest finished report (status ready / running / none / failed). " +
  "view=summary leaves out the per item list. Nothing is imported or written to LeadSimple, AppFolio or VestLaunch.";
const FFL_PLACEMENT_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    refresh: { type: "boolean" as const, description: "true = start a new run (answers at once; read the result a few minutes later)." },
    view: { type: "string" as const, enum: ["summary", "full"], description: "summary = counts, human calls and AppFolio fixes only. Default full." },
  },
  additionalProperties: false,
};

// --- SMART TOOLS: LeadSimple import (Monday cutover) ---
// Preview is read only. The run is refused by the CRM unless FFL_LEADSIMPLE_IMPORT_ENABLED
// is on, confirm equals the reviewed dry run's generatedAt, and processes are named.
const FFL_IMPORT_PLAN_TOOL_NAME = "get_ffl_leadsimple_import_plan";
const FFL_IMPORT_PLAN_TOOL_DESC =
  "FFL only, read only. What the LeadSimple import would do with the latest stored placement dry run: " +
  "per item ready, blocked (with the reason) or already imported, for 03 Leasing, 08 Renewals and 12 Off Boarding. " +
  "tracks (optional) previews the off boarding track per LeadSimple id. Writes nothing.";
const FFL_IMPORT_PLAN_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    tracks: { type: "object" as const, description: "Optional { leadsimpleId: 'standard' | 'selling' | 'listing_only' } for off boarding items." },
  },
  additionalProperties: false,
};
const FFL_IMPORT_RUN_TOOL_NAME = "run_ffl_leadsimple_import";
const FFL_IMPORT_RUN_TOOL_DESC =
  "FFL only. WRITES to VestLaunch: imports open LeadSimple items into FFL Ops at the stage the reviewed dry run proposed. " +
  "Only on Mo's explicit yes. The CRM refuses unless FFL_LEADSIMPLE_IMPORT_ENABLED is on, confirm equals the dry run's " +
  "generatedAt, and processes names which of 03, 08, 12 to import (each process's own switch must be on). Sends nothing.";
const FFL_IMPORT_RUN_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    confirm: { type: "string" as const, description: "The reviewed dry run's generatedAt, exactly." },
    processes: { type: "array" as const, items: { type: "string" as const, enum: ["03", "08", "12"] }, description: "Which processes to import." },
    tracks: { type: "object" as const, description: "Off boarding track per LeadSimple id: 'standard' | 'selling' | 'listing_only'." },
  },
  required: ["confirm", "processes"],
  additionalProperties: false,
};

async function getFflLeadsimpleImportPlan(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const query: Record<string, string> = {};
  if (rawArgs.tracks && typeof rawArgs.tracks === "object") query.tracks = JSON.stringify(rawArgs.tracks);
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/ops/leadsimple-import", query);
  if (!resp.success) throw new Error(`leadsimple-import plan failed (HTTP ${resp.statusCode}): ${resp.error}`);
  return { ...(resp.data as Record<string, unknown>), source: "native:/api/v1/ops/leadsimple-import" };
}

async function runFflLeadsimpleImport(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const body = { confirm: rawArgs.confirm, processes: rawArgs.processes, tracks: rawArgs.tracks ?? {} };
  const resp = await crmRequest<Record<string, unknown>>(cfg, "POST", "/api/v1/ops/leadsimple-import", undefined, body);
  if (!resp.success) throw new Error(`leadsimple-import refused or failed (HTTP ${resp.statusCode}): ${resp.error}`);
  return { ...(resp.data as Record<string, unknown>), source: "native:/api/v1/ops/leadsimple-import" };
}

async function getFflLeadsimplePlacement(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const query: Record<string, string> = {};
  if (rawArgs.refresh === true) query.refresh = "1";
  if (rawArgs.view === "summary") query.view = "summary";
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-leadsimple-placement", query);
  if (!resp.success) {
    throw new Error(
      `ffl-leadsimple-placement endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool needs GET /api/v1/analytics/ffl-leadsimple-placement deployed, an FFL key with scope properties:read (or *), " +
        "and FFL_LEADSIMPLE_CHECK_ENABLED on.",
    );
  }
  return { ...(resp.data as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-leadsimple-placement" };
}

// --- SMART TOOL: get_ffl_delinquency ---
// Thin-agent / smart-tools (D13). Returns FFL delinquency metrics (Company Numbers
// row 14, B14-F14) computed server-side from AppFolio, dummy accounts EXCLUDED. Reads
// the native CRM endpoint /api/v1/analytics/ffl-delinquency - no fallback (only that
// endpoint can see property names to drop dummies and sum charge_detail/delinquency).
// READ-ONLY.
const FFL_DEL_TOOL_NAME = "get_ffl_delinquency";
const FFL_DEL_TOOL_DESC =
  "Smart server-side aggregation: returns FFL delinquency metrics for Company Numbers " +
  "row 14 (B14-F14), dummy accounts EXCLUDED (/zdummy/i + 1201 Fannin). Computed from AppFolio " +
  "delinquency + charge_detail + rent_roll. LEAN by default — returns exactly what the sheet " +
  "needs: { delinquency_pct (B14, LIVE 'today'), start_of_week_pct (C14), balances_over_500 " +
  "(D14), evictions_filed (E14), last_month_pct (F14; null => leave F14 BLANK), evictions_detail, " +
  "evict_coverage_status, window, cells, as_of, source }. Pass verbose=true ONLY when a human is " +
  "debugging — it adds the full charge/bucket diagnostics (VERY large at month end). B14 = gross " +
  "aging-bucket balance / sum(charge_detail Occupancy charges this month); it is date-sensitive " +
  "(high right after the 1st, falls as auto-pay clears). today = America/Chicago. " +
  "Source = /api/v1/analytics/ffl-delinquency. Read-only.";
const FFL_DEL_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    verbose: {
      type: "boolean" as const,
      description:
        "Default false (lean: cell values + gates only). true = full diagnostic payload (very large at month end; for human debugging, not daily runs).",
    },
  },
  additionalProperties: false,
};

async function getFflDelinquency(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-delinquency");
  if (!resp.success) {
    throw new Error(
      `ffl-delinquency endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/ffl-delinquency (ffl-crm PR #542) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).delinquency_pct !== "number") {
    throw new Error("ffl-delinquency endpoint returned an unexpected shape (no numeric delinquency_pct).");
  }
  const full = d as Record<string, unknown>;
  if (rawArgs.verbose === true) {
    return { ...full, source: "native:/api/v1/analytics/ffl-delinquency" };
  }
  // LEAN projection (2026-08-31): the full payload (month_billed_by_charge with
  // one line per distinct charge description, charge_detail_diagnostics,
  // delinquency_bucket_diagnostics, ...) grows through the month — ~18KB by the
  // 31st — and was implicated in the 8/30-8/31 morning sessions dying before
  // rows 9/14 were written. The agent needs cell values + gate signals only.
  const coverage = (full.evict_coverage ?? {}) as Record<string, unknown>;
  return {
    delinquency_pct: full.delinquency_pct,
    start_of_week_pct: full.start_of_week_pct,
    balances_over_500: full.balances_over_500,
    evictions_filed: full.evictions_filed,
    last_month_pct: full.last_month_pct,
    f14_rule: "last_month_pct null => leave F14 BLANK, never guess",
    evictions_detail: full.evictions_detail,
    evict_coverage_status: coverage.status ?? null,
    window: full.window,
    cells: full.cells,
    as_of: full.as_of,
    verbose_hint: "pass verbose=true for the full charge/bucket diagnostic breakdown",
    source: "native:/api/v1/analytics/ffl-delinquency",
  };
}

// --- SMART TOOL: get_delinquency_worklist ---
// FFL Delinquency Agent (company-hq projects/tech/ffl-2026-delinquency-agent), Phase 1
// read-only. Wraps the native endpoint /api/v1/analytics/ffl-delinquency-worklist
// (ffl-crm PR #1593): every late unit across AppFolio + ResMan (Cranbrook) with state,
// stage, late-day, fee eligibility, notice rule/gate and the ladder steps due TODAY
// with owner (agent = templated send, human = call / notice / decision). The agent never
// counts days or reads a statute — the rules live in ffl-crm src/lib/delinquency/rules.ts.
const DEL_WORKLIST_TOOL_NAME = "get_delinquency_worklist";
const DEL_WORKLIST_TOOL_DESC =
  "FFL Delinquency Agent smart tool (Phase 1, READ-ONLY). Returns every late unit across " +
  "AppFolio (single-family, dummies excluded) + ResMan (Cranbrook Forest) as computed rows: " +
  "{ unit_id, portfolio, property, unit, state, tenant, balance, current_period_balance, " +
  "days_past_due, stage (grace|late_rent|notice_pending|notice_served|eviction_ready|frozen|" +
  "carried_balance|needs_human|resolved), late_day, fee_eligible(+from), steps_due_today " +
  "[{type, template_id, owner: agent|human}], notice {required_type, min_days, methods, " +
  "preconditions_met, blocked_reason, served_at, clock_ends}, flags } plus a summary " +
  "(by_state, by_stage, agent vs human steps, blocked notices, cares_unknown). State rules " +
  "TX/VA/MD/DC (GA parked) are DRAFT — not attorney-reviewed. Agent rule: act only on steps " +
  "with owner=agent and only from approved templates; every owner=human step becomes a task " +
  "for Zulema; NEVER send anything about eviction/court/notices yourself. Pass rows=false for " +
  "the summary only (Ruckus post). Source = /api/v1/analytics/ffl-delinquency-worklist.";
const DEL_WORKLIST_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    date: {
      type: "string" as const,
      description: "Optional YYYY-MM-DD (America/Chicago) to evaluate as-of; default today. For validation runs.",
    },
    rows: {
      type: "boolean" as const,
      description: "Default true. false = summary only (small; for the daily Ruckus post).",
    },
  },
  additionalProperties: false,
};

async function getDelinquencyWorklist(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const qs = new URLSearchParams();
  if (typeof rawArgs.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawArgs.date)) qs.set("date", rawArgs.date);
  if (rawArgs.rows === false) qs.set("rows", "0");
  const path = "/api/v1/analytics/ffl-delinquency-worklist" + (qs.toString() ? `?${qs}` : "");
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", path);
  if (!resp.success) {
    throw new Error(
      `ffl-delinquency-worklist endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "Requires GET /api/v1/analytics/ffl-delinquency-worklist (ffl-crm PR #1593) deployed and a key with properties:read.",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || !("summary" in d)) {
    throw new Error("ffl-delinquency-worklist endpoint returned an unexpected shape (no summary).");
  }
  return { ...d, source: "native:/api/v1/analytics/ffl-delinquency-worklist" };
}

// --- SMART TOOL: report_run_complete ---
// Completion marker for the daily-cron spend guard (workforce-hub.ts v2,
// 2026-08-31). A daily Managed Agent calls this ONCE, as its LAST action, after
// EVERY item in its daily scope is done for today (filled now, or verified
// already done). It writes a "WORK COMPLETE" run-status row to the hub; the
// retry cron slots read that row and stand down. Without it the final (heal-
// window) slots always wake — costing a short session, never correctness.
// Requires agent:write (or *) on the caller's key; the row itself is written
// with the server's own hub key.
const RUN_COMPLETE_TOOL_NAME = "report_run_complete";
const RUN_COMPLETE_TOOL_DESC =
  "Mark your DAILY SCOPE COMPLETE for today (America/Chicago) so the retry cron slots stand " +
  "down. Call ONCE, as your LAST action, ONLY when every item in your scope is done for today " +
  "(written now, or verified already done) — NEVER when any item is missing, blanked, or gated. " +
  `Writes a '${WORK_COMPLETE_PREFIX}' run-status row to the workforce hub. Best-effort: if this ` +
  "tool errors, report the error and finish — do not retry more than once and never let it " +
  "block your run. Requires agent:write (or *) scope.";
const RUN_COMPLETE_AGENT_KEYS = [
  "occupancy",
  "sales-lead-count",
  "showmojo",
  "cranbrook-cfa",
  "cranbrook-cf-leads",
  "onboarding",
] as const;
const RUN_COMPLETE_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    agent_key: {
      type: "string" as const,
      enum: [...RUN_COMPLETE_AGENT_KEYS],
      description: "Your own workforce agentKey (matches the cron's run-status rows).",
    },
    detail: {
      type: "string" as const,
      description: "One line: which items were filled vs already done (max 300 chars).",
    },
  },
  required: ["agent_key"],
  additionalProperties: false,
};

async function reportRunComplete(rawArgs: Record<string, unknown>): Promise<unknown> {
  const agentKey = typeof rawArgs.agent_key === "string" ? rawArgs.agent_key : "";
  if (!(RUN_COMPLETE_AGENT_KEYS as readonly string[]).includes(agentKey)) {
    throw new Error(
      `agent_key must be one of: ${RUN_COMPLETE_AGENT_KEYS.join(", ")} (got '${agentKey}').`,
    );
  }
  const detail = typeof rawArgs.detail === "string" ? rawArgs.detail : undefined;
  await reportWorkComplete(agentKey, detail);
  return {
    ok: true,
    agent_key: agentKey,
    marker: WORK_COMPLETE_PREFIX,
    note: "Retry cron slots for this agent will stand down for the rest of today.",
  };
}

// --- SMART TOOL: get_ffl_homes ---
// Thin-agent / smart-tools (D13). Returns FFL "Homes" metrics (Company Numbers row 20,
// A20/B20/D20/E20) computed server-side from ShowMojo + AppFolio. Reads the native CRM
// endpoint /api/v1/analytics/ffl-homes - no fallback (only that endpoint can join
// ShowMojo listings with the AppFolio rent roll and exclude Z-named/dummy properties).
// READ-ONLY.
const FFL_HOMES_TOOL_NAME = "get_ffl_homes";
const FFL_HOMES_TOOL_DESC =
  "Smart server-side aggregation: returns FFL 'Homes' metrics for Company Numbers row 20 " +
  "(A20/B20/D20/E20). Combines ShowMojo listings with the AppFolio rent roll. Returns " +
  "{ homes_listed (A20 = count of ShowMojo RENT + STATUS_ACTIVE listings), listed_rent_total " +
  "(B20 = sum of their rent), homes_to_list (D20 = AppFolio Vacant-Unrented/Notice-Unrented, " +
  "not pre-leased, name not starting with Z, 1201 Fannin excluded, and NOT already on ShowMojo), " +
  "fmr_potential (E20 = sum of advertised->market->current rent over D20), homes_components, " +
  "showmojo_diagnostics, rent_roll_status_breakdown, rent_roll_sample_keys, to_list_sample, " +
  "window, cells, as_of, source }. C20 is a blank separator (never written). IMPORTANT: if " +
  "showmojo_diagnostics.ok is false or auth_style is null, the ShowMojo token/header failed - " +
  "A20/B20 read 0 and D20 is over-counted; do NOT write the sheet in that case. " +
  "to_list_block lines may end with '— FLAG: ...' when a to-list unit looks tenant-occupied " +
  "(not_on_market_flags); write the block verbatim. Flagged units still count in D20/E20. " +
  "Source = /api/v1/analytics/ffl-homes. No arguments. Read-only.";
const FFL_HOMES_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getFflHomes(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-homes");
  if (!resp.success) {
    throw new Error(
      `ffl-homes endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/ffl-homes (ffl-crm PR #552) to be deployed, " +
        "SHOWMOJO_API_TOKEN set in ffl-crm env, and the Bearer key to have scope properties:read (or *).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).homes_listed !== "number") {
    throw new Error("ffl-homes endpoint returned an unexpected shape (no numeric homes_listed).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-homes" };
}

// --- SMART TOOL: get_ffl_onboarding ---
// Thin-agent / smart-tools (D13). Returns the owner-onboarding roster for the Company
// Numbers onboarding block: one row per owner-property, from the day the agreement is
// signed until the property is on the market or rented. Every stage, exit rule and stall
// clock is resolved server-side. Reads /api/v1/analytics/ffl-onboarding. READ-ONLY.
const FFL_ONBOARDING_TOOL_NAME = "get_ffl_onboarding";
const FFL_ONBOARDING_TOOL_DESC =
  "Smart server-side aggregation: returns the owner-onboarding roster for the Company Numbers " +
  "onboarding block - one row per owner-property, from signing until the property is LISTED or " +
  "RENTED, whichever comes first (the row shows that day, then drops automatically). Cohort = every OwnerIntake, " +
  "complete or not. Returns { in_flight, stalled_count, rows, exited, stall_thresholds, sources, " +
  "diagnostics, as_of, source }. Each row: { ownerName, propertyAddress, signedAt, daysSinceSigned, " +
  "intake ('done' | '<n>%' | 'not started'), intakeDoneAt, orientation, inLeadSimple, onMarket, " +
  "pmOnlyWaiting, rented, stalled ({ stage, label, daysOverdue, text } or null; daysOverdue is days PAST the step's due day; " +
  "write text, e.g. 'orientation · 2d late', verbatim in column K), serviceTypeAssumed, " +
  "orientationHeld (column L: write ☑ when true, ☐ when false), leadsimpleApplies (false for TP_ONLY: " +
  "write 'n/a (TP only)' in column G) }. listed_open_steps_line (string or null) names listed " +
  "homes that left the roster with a step still overdue: write it verbatim in column A of the " +
  "first row after the roster. Rows whose management end date " +
  "has passed are dropped automatically. " +
  "SHEET BLOCK (2026-12-28): `sheet` = { title, headers (10), rows (ready-to-write 10-cell arrays: Owner, " +
  "Property, Signed, Days, W-9 / Intake, Orientation, In LeadSimple, Type, Next Step Owner, Status / Waiting On; " +
  "oldest signing first), in_flight, stalled, owner_cancelling, canceled (left out), leadsimple, detail }. " +
  "The Company Numbers onboarding block is written from `sheet` verbatim; columns K/L and " +
  "listed_open_steps_line are retired there. " +
  "Rows are pre-sorted worst-first (most overdue, then longest-signed), so truncating the list " +
  "only ever drops HEALTHY rows. IMPORTANT: honour sources - if sources.showmojo_ok is false, the " +
  "On Market column is UNKNOWN, not empty; leave it alone rather than writing a blank. Same for " +
  "sources.rent_roll_ok and the Rented column. " +
  "Source = /api/v1/analytics/ffl-onboarding. No arguments. Read-only.";
const FFL_ONBOARDING_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getFflOnboarding(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-onboarding");
  if (!resp.success) {
    throw new Error(
      `ffl-onboarding endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/ffl-onboarding (ffl-crm PR #890) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || !Array.isArray((d as Record<string, unknown>).rows)) {
    throw new Error("ffl-onboarding endpoint returned an unexpected shape (no rows array).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-onboarding" };
}

// --- SMART TOOL: get_ffl_churn_risk ---
// Thin-agent / smart-tools (D13). Churn Radar: every owner scored 0-100 for churn risk,
// ranked by risk x revenue, with plain-English reasons. All joins (AppFolio directory +
// rent roll, onboarding stalls, open work orders, CRM fees/refunds) and scoring happen
// server-side in ffl-crm. Reads /api/v1/analytics/ffl-churn-risk. READ-ONLY.
const FFL_CHURN_TOOL_NAME = "get_ffl_churn_risk";
const FFL_CHURN_TOOL_DESC =
  "Churn Radar smart tool: returns FFL landlord owners ranked by churn risk x revenue, scored " +
  "server-side (0-100, higher = more likely to cancel; tiers red >=70, orange 45-69, yellow 25-44, " +
  "green <25; owners who already gave notice score 100 with leaving=true). Returns { as_of, fresh, counts, leaving, " +
  "mrr_cents, mrr_at_risk_cents, mrr_estimated, portfolio, owners, " +
  "recent_losses (kind churn | listing_only), sources, method, scoreboard_url }. Each owner: { owner, score, tier, " +
  "leaving, last_contact_at, trend_7d, doors, " +
  "addresses, monthly_fee_cents, tenure_days, override, reasons (plain-English, strongest first), " +
  "pillars {financial, leasing, onboarding, service, engagement, relationship} (null = no data yet, " +
  "NOT healthy), opportunity_id }. Reads the board the hourly cron keeps fresh; refresh=true re-scores " +
  "now (slow, ~30s, 4 AppFolio calls - use only when asked for live numbers). Filter with tier " +
  "(e.g. 'red' or 'red,orange') and limit (default 25). IMPORTANT: if sources.*_ok is false, that " +
  "signal was left out - say so rather than calling owners healthy. " +
  "Source = /api/v1/analytics/ffl-churn-risk. Read-only.";
const FFL_CHURN_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    tier: { type: "string", description: "Optional tier filter: red | orange | yellow | green, or a comma list like 'red,orange'." },
    limit: { type: "integer", minimum: 1, maximum: 500, description: "Max owners to return (default 25)." },
    refresh: { type: "boolean", description: "Re-score now instead of reading the saved board (slow). Default false." },
  },
  additionalProperties: false,
};

async function getFflChurnRisk(cfg: Cfg, args: { tier?: string; limit?: number; refresh?: boolean }): Promise<unknown> {
  const q = new URLSearchParams();
  if (args.tier) q.set("tier", String(args.tier));
  if (args.limit) q.set("limit", String(args.limit));
  if (args.refresh) q.set("refresh", "1");
  const qs = q.toString();
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", `/api/v1/analytics/ffl-churn-risk${qs ? `?${qs}` : ""}`);
  if (!resp.success) {
    throw new Error(
      `ffl-churn-risk endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/ffl-churn-risk (ffl-crm Churn Radar PR) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || !Array.isArray((d as Record<string, unknown>).owners)) {
    throw new Error("ffl-churn-risk endpoint returned an unexpected shape (no owners array).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-churn-risk" };
}

// --- SMART TOOL: get_ffl_leasing ---
// Thin-agent / smart-tools (D13). Returns FFL "Apps & Leases" metrics (Company Numbers
// row 23, A23-E23) computed server-side. Leases-signed (C23/D23/E23) come from AppFolio
// lease_history (NEW leases = Renewal="No", by countersigned date). Apps (A23/B23) come
// from BoomPay once wired into the endpoint (null + apps_available:false until then; the
// agent must not write A23/B23 while apps_available is false). Reads the native CRM
// endpoint /api/v1/analytics/ffl-leasing - no fallback. READ-ONLY.
const FFL_LEASING_TOOL_NAME = "get_ffl_leasing";
const FFL_LEASING_TOOL_DESC =
  "Smart server-side aggregation: returns FFL 'Apps & Leases' metrics for Company Numbers " +
  "row 23 (A23-E23), dummy accounts EXCLUDED (/zdummy/i + 1201 Fannin). Returns " +
  "{ apps_this_month (A23), apps_last_month (B23), apps_available, apps_diagnostics, " +
  "leases_signed_week (C23), leases_signed_month (D23), leases_signed_last_month (E23), " +
  "per-window detail lists, leases_components, excluded_properties, window, cells, as_of, source }. " +
  "Leases = AppFolio lease_history NEW leases (Renewal='No') keyed on countersigned_date; week is " +
  "Sun-Sat. IMPORTANT: apps_this_month/apps_last_month are the BoomPay 'true source' and are NULL " +
  "until BoomPay is wired - if apps_available is false, do NOT write A23/B23 (write only C23/D23/E23). " +
  "Source = /api/v1/analytics/ffl-leasing. No arguments. Read-only.";
const FFL_LEASING_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getFflLeasing(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-leasing");
  if (!resp.success) {
    throw new Error(
      `ffl-leasing endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/ffl-leasing (ffl-crm PR #561) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).leases_signed_month !== "number") {
    throw new Error("ffl-leasing endpoint returned an unexpected shape (no numeric leases_signed_month).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-leasing" };
}

// --- SMART TOOL: get_ffl_sales_calls ---
// Thin-agent / smart-tools (D13). Returns FFL "Sales - Calls (made contact or discovery
// call)" metrics (Company Numbers row 27, B27-E27) computed server-side. MATCHES the
// Smarketing scorecard's "Appointments Completed" definition (locked with Mo 2026-06-04).
// Reads the native CRM endpoint /api/v1/analytics/ffl-sales-calls - no fallback. READ-ONLY.
const FFL_SALES_TOOL_NAME = "get_ffl_sales_calls";
const FFL_SALES_TOOL_DESC =
  "Smart server-side aggregation: returns FFL 'Sales - Calls (made contact or discovery call)' " +
  "metrics for Company Numbers row 27 (B27-E27). MATCHES the scorecard 'Appointments Completed' " +
  "rule: each SALES-workspace opportunity counts ONCE, in the period of its earliest appointment " +
  "evidence - (a) a logged phone call >5 min before signing, (b) a stage move into Discovery " +
  "Completed / Proposal Sent / Decision Pending / Agreement Out, or (c) a human (non-self-serve) " +
  "SIGNED_CLIENT signing. Opps with no evidence (only 'made contact'/Connected, or self-serve " +
  "signups) are NOT counted. Returns { this_week (B27), this_month (C27), last_month (D27), " +
  "quarter (E27), appts_considered, as_of, window_bounds, cells, definition }. Windows = " +
  "America/Chicago, week Sun-Sat (lines up with row 26). Optional 'as_of' (YYYY-MM-DD). " +
  "Source = /api/v1/analytics/ffl-sales-calls. Read-only.";
const FFL_SALES_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    as_of: {
      type: "string",
      description:
        "Optional reference date YYYY-MM-DD (America/Chicago). Windows computed as of the end " +
        "of that day. Defaults to the current time.",
    },
  },
  additionalProperties: false,
};

async function getFflSalesCalls(cfg: Cfg, args: Record<string, unknown>): Promise<unknown> {
  const asOf = typeof args.as_of === "string" ? args.as_of.trim() : "";
  const query: Record<string, unknown> = {};
  if (asOf) query.as_of = asOf;
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-sales-calls", query);
  if (!resp.success) {
    throw new Error(
      `ffl-sales-calls endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/ffl-sales-calls (ffl-crm PR #579) to be deployed " +
        "and the Bearer key to have scope opportunities:read (or *).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).this_week !== "number") {
    throw new Error("ffl-sales-calls endpoint returned an unexpected shape (no numeric this_week).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-sales-calls" };
}

// --- SMART TOOL: get_cfa_numbers ---
// Thin-agent / smart-tools (D13). Returns the CFA (Cranbrook Forest / ResMan) Company
// Numbers rows computed server-side: Occupancy row 5 (B5/F5/G5), Renewals row 10
// (B10-F10), Delinquency row 15 (B15-F15) - mirrors the FFL row definitions (Mo
// 2026-06-10). ResMan has NO API: a fetcher on the FFL VPS exports the Cranbrook CSVs
// headlessly pre-dawn and pushes them to ffl-crm; /api/v1/analytics/cfa-numbers computes
// on read. Reads that native endpoint - no fallback. READ-ONLY.
const CFA_TOOL_NAME = "get_cfa_numbers";
const CFA_TOOL_DESC =
  "Smart server-side aggregation: returns the CFA (Cranbrook Forest Apartments / ResMan) " +
  "Company Numbers rows - Occupancy row 5 (B5/F5/G5), Renewals row 10 (B10-F10), Delinquency " +
  "row 15 (B15-F15) - mirroring the FFL row definitions. Data comes from the pre-dawn VPS " +
  "ResMan fetcher via ffl-crm. CRITICAL: response includes `stale` - when stale=true the data " +
  "is NOT from today (America/Chicago) and the agent MUST NOT write any CFA cell (write " +
  "nothing + flag). Cells that return null are unmapped/unavailable and MUST be skipped, " +
  "never guessed. Returns { stale, data_date_ct, occupancy, renewals, delinquency, " +
  "report_status, raw_previews, cells, definition }. " +
  "Source = /api/v1/analytics/cfa-numbers. No arguments. Read-only.";
const CFA_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getCfaNumbers(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/cfa-numbers");
  if (!resp.success) {
    throw new Error(
      `cfa-numbers endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/cfa-numbers (ffl-crm PR #583) to be deployed, " +
        "the Bearer key to have scope properties:read (or *), and the VPS ResMan fetcher to have " +
        "pushed at least once (check /opt/ffl-resman-fetcher/last-run.json on the VPS).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).stale !== "boolean") {
    throw new Error("cfa-numbers endpoint returned an unexpected shape (no boolean stale flag).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/cfa-numbers" };
}

// --- SMART TOOL: get_cf_lead_numbers ---
// Thin-agent / smart-tools (D13). Returns the Cranbrook "CF Leasing Leads" counts for the
// Company Numbers "CFA Leasing -> Leads" row (B35:E35) and the Tours row (B36:D36), computed
// by ffl-crm from VestLaunch's Cranbrook Rental Leads pipeline (no longer LeadSimple; the
// VPS LeadSimple feed is retired, Mo 2026-11-24). (Definition continues at the tool below.)
// --- SMART TOOLS: get_leasing_triage / act_leasing_triage ---
// The cloud triage surface for the Cranbrook AI leasing agent (2026-08-30,
// Mo: "I don't want it relying on my mac"). The scheduled morning triage
// runner has no Mac, no .env.prod, and no LeadSimple MCP — these two tools
// are how it sees who is stuck and files an OWNED task about it.
// get_leasing_triage is READ-ONLY; act_leasing_triage can only escalate
// (needs-a-human row + RingCentral ping + LeadSimple note, deduped per
// conversation) or resolve — it can never message a renter.
const LEASING_TRIAGE_TOOL_NAME = "get_leasing_triage";
const LEASING_TRIAGE_TOOL_DESC =
  "Cranbrook AI leasing agent triage state, read-only: the latest heartbeat (with its problems " +
  "list), every open needs-a-human row (7d, with repeatCount so day-4 repeats are visible), every " +
  "past tour still missing a Toured/No-show outcome, and a compact card per referenced " +
  "conversation (stage, opt-out state, post-tour check-in state, prequal, last 3 messages, " +
  "transcript link). Built for the scheduled morning triage runner so it needs no Mac and no " +
  ".env.prod. Requires ffl-crm GET /api/v1/analytics/leasing-triage deployed and the Bearer key " +
  "to have scope properties:read (or *). No arguments. Read-only.";
const LEASING_TRIAGE_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getLeasingTriage(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/leasing-triage");
  if (!resp.success) {
    throw new Error(
      `leasing-triage endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/leasing-triage (ffl-crm) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  return { ...(resp.data as Record<string, unknown>), source: "native:/api/v1/analytics/leasing-triage" };
}

const LEASING_TRIAGE_ACT_TOOL_NAME = "act_leasing_triage";
const LEASING_TRIAGE_ACT_TOOL_DESC =
  "Perform one triage action on a Cranbrook leasing conversation. action='escalate' files the " +
  "OWNED task: one deduped needs-a-human row, one RingCentral ping, and a note on the LeadSimple " +
  "card — lead the reason with who should own it and what to do (e.g. 'OWNER: leasing team — call " +
  "Amiyai today; opted out of SMS, phone is the only channel'). action='resolve' dissolves the " +
  "open needs-a-human row(s) for a conversation whose work is confirmed done — never resolve to " +
  "tidy a list. This tool can NEVER message a renter, close a conversation, or record a tour " +
  "outcome. Requires ffl-crm POST /api/v1/analytics/leasing-triage deployed and the Bearer key to " +
  "have scope properties:read (or *).";
const LEASING_TRIAGE_ACT_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    action: { type: "string" as const, enum: ["escalate", "resolve"], description: "What to do." },
    conversationId: { type: "string" as const, description: "The leasing conversation id (from get_leasing_triage)." },
    reason: {
      type: "string" as const,
      description:
        "For escalate: the owned ask — WHO should do WHAT by WHEN, plus why. For resolve: what was done and how you verified it.",
    },
    category: { type: "string" as const, description: "Optional short category slug (default 'triage')." },
    urgency: { type: "string" as const, enum: ["normal", "urgent"], description: "Default normal." },
  },
  required: ["action", "conversationId", "reason"],
  additionalProperties: false,
};

async function actLeasingTriage(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const action = rawArgs.action;
  const conversationId = rawArgs.conversationId;
  const reason = rawArgs.reason;
  if (action !== "escalate" && action !== "resolve") throw new Error('action must be "escalate" or "resolve".');
  if (typeof conversationId !== "string" || !conversationId.trim()) throw new Error("conversationId is required.");
  if (typeof reason !== "string" || !reason.trim()) throw new Error("reason is required.");
  const resp = await crmRequest<Record<string, unknown>>(cfg, "POST", "/api/v1/analytics/leasing-triage", undefined, {
    action,
    conversationId,
    reason,
    category: typeof rawArgs.category === "string" ? rawArgs.category : undefined,
    urgency: rawArgs.urgency === "urgent" ? "urgent" : "normal",
  });
  if (!resp.success) {
    throw new Error(
      `leasing-triage POST failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires POST /api/v1/analytics/leasing-triage (ffl-crm) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  return { ...(resp.data as Record<string, unknown>), source: "native:/api/v1/analytics/leasing-triage" };
}

// --- SMART TOOL: record_tour_outcome (Mo, 2026-09-16) ---
// "Is Ruckus smart enough that if I tell it the outcome it can tell the agent
// and move the stage in LeadSimple?" — it was not: recording Toured/No-show was
// a desk-page button only. This is the pen. The OBSERVER is still a person:
// reportedBy is required and is written onto the record. The CRM refuses a
// second, different answer (first word stands) and moves the LeadSimple card
// (toured → Tour Follow-Up, no_show → Tour No Show) best-effort.
const TOUR_OUTCOME_TOOL_NAME = "record_tour_outcome";
const TOUR_OUTCOME_TOOL_DESC =
  "Record that a Cranbrook tour happened (toured) or the renter did not come (no_show), on a PERSON's " +
  "word — Mo, Sergio or the Cranbrook office telling you in RingCentral, or answering the 8 PM ask. " +
  "Pass reportedBy = that person's name; never yours, never inferred from a transcript or from silence. " +
  "Identify the renter by conversationId (from get_leasing_triage.unrecordedTours) OR by renterName — a " +
  "name is matched against the past tours still missing an outcome; if it matches nobody or more than one, " +
  "the tool returns the candidates instead of guessing — list them and ask. The CRM writes the outcome and " +
  "the reporter's name into the conversation, and moves the LeadSimple card (toured → 'Tour Follow-Up " +
  "(didn't apply)', no_show → 'Tour No Show') when the stage ids are configured; read `leadsimple` in the " +
  "result and say what happened to the card. An outcome already on record is returned as ok:false / " +
  "already_recorded — say what is on record, do not claim you recorded it. Requires ffl-crm POST " +
  "/api/v1/leasing/conversations/:id/tour-outcome and a key with scope leasing:write (or *).";
const TOUR_OUTCOME_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    outcome: { type: "string" as const, enum: ["toured", "no_show"], description: "What the person said happened." },
    reportedBy: {
      type: "string" as const,
      description: "The PERSON who observed or reported the outcome, e.g. 'Mo Hashem'. Required. Never an agent.",
    },
    conversationId: { type: "string" as const, description: "Leasing conversation id, when you have it." },
    renterName: {
      type: "string" as const,
      description: "The renter's name as the person wrote it (e.g. 'Jameisha', 'Walter B'), when you have no id.",
    },
  },
  required: ["outcome", "reportedBy"],
  additionalProperties: false,
};

function normName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Match a person's loose spelling ("Walter", "walter b", "Jameisha Rogers")
 * against the unrecorded-tour roster. Exact full-name match wins; otherwise
 * every roster row whose full name starts with / contains the given words is
 * a candidate. One candidate = a match; zero or several = ask, never guess.
 */
export function matchUnrecordedTour(
  renterName: string,
  roster: Array<{ conversationId: string; name: string | null }>,
): { match?: { conversationId: string; name: string | null }; candidates: Array<{ conversationId: string; name: string | null }> } {
  const q = normName(renterName);
  if (!q) return { candidates: [] };
  const rows = roster.filter((r) => r.name);
  const exact = rows.filter((r) => normName(r.name!) === q);
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  if (exact.length > 1) return { candidates: exact };
  const words = q.split(" ");
  const loose = rows.filter((r) => {
    const n = normName(r.name!);
    const parts = n.split(" ");
    // every query word must prefix-match some word of the roster name
    return words.every((w) => parts.some((p) => p.startsWith(w)));
  });
  if (loose.length === 1) return { match: loose[0], candidates: loose };
  return { candidates: loose };
}

async function recordTourOutcome(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const outcome = rawArgs.outcome;
  if (outcome !== "toured" && outcome !== "no_show") throw new Error('outcome must be "toured" or "no_show".');
  const reportedBy = typeof rawArgs.reportedBy === "string" ? rawArgs.reportedBy.trim() : "";
  if (!reportedBy) throw new Error("reportedBy is required — the name of the PERSON who said so.");
  if (/\b(ruckus|agent|assistant|claude|bot)\b/i.test(reportedBy)) {
    throw new Error("reportedBy must be a person, not an agent. Who told you the outcome?");
  }

  let conversationId = typeof rawArgs.conversationId === "string" ? rawArgs.conversationId.trim() : "";
  let matchedName: string | null = null;

  if (!conversationId) {
    const renterName = typeof rawArgs.renterName === "string" ? rawArgs.renterName.trim() : "";
    if (!renterName) throw new Error("Give conversationId or renterName.");
    const triage = (await getLeasingTriage(cfg)) as { unrecordedTours?: Array<{ conversationId: string; name: string | null; startTime?: string; daysAgo?: number }> };
    const roster = (triage.unrecordedTours ?? []).map((t) => ({ conversationId: t.conversationId, name: t.name ?? null, startTime: t.startTime, daysAgo: t.daysAgo }));
    const { match, candidates } = matchUnrecordedTour(renterName, roster);
    if (!match) {
      return {
        ok: false,
        reason: candidates.length === 0 ? "no_match" : "ambiguous",
        renterName,
        candidates: candidates.length > 0 ? candidates : roster,
        hint:
          candidates.length === 0
            ? "Nobody on the unrecorded-tour list matches that name. Show the person the list above and ask which one they mean (or whether the tour was never booked through the agent)."
            : "More than one unrecorded tour matches. Show the candidates and ask which one.",
      };
    }
    conversationId = match.conversationId;
    matchedName = match.name;
  }

  const resp = await crmRequest<Record<string, unknown>>(
    cfg,
    "POST",
    `/api/v1/leasing/conversations/${encodeURIComponent(conversationId)}/tour-outcome`,
    undefined,
    { outcome, reportedBy },
  );
  if (!resp.success) {
    throw new Error(
      `tour-outcome POST failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires POST /api/v1/leasing/conversations/:id/tour-outcome (ffl-crm) to be deployed " +
        "and the Bearer key to have scope leasing:write (or *).",
    );
  }
  return {
    ...(resp.data as Record<string, unknown>),
    ...(matchedName ? { matchedName } : {}),
    source: "native:/api/v1/leasing/conversations/:id/tour-outcome",
  };
}

// --- SMART TOOL: close_lead_lost (Mo, 2026-09-16, 8:01 PM) ---
// "allannah also toured but i dont think she really qualifies so just move
// her to lost" — Ruckus recorded the tour, moved the card to Tour Follow-Up,
// then told Mo that Lost was a manual step. It was not supposed to be, and the
// 45-day post-tour cadence would have kept texting her. This is the pen for
// "a person decided this lead is lost": the CRM closes the conversation (which
// stops every automated follow-up), writes who/why, and moves the LeadSimple
// card to Lost. The DECIDER is still a person: reportedBy is required.
const CLOSE_LOST_TOOL_NAME = "close_lead_lost";
const CLOSE_LOST_TOOL_DESC =
  "Mark a Cranbrook lead LOST because a PERSON decided so — Mo, Sergio or the office telling you in " +
  "RingCentral ('she doesn't really qualify, move her to lost', 'he found another place', 'stop following " +
  "up with her'). Pass reportedBy = that person's name (the RingCentral sender of the message, unless they " +
  "are relaying someone else's decision); never yours. Pass reason = their words for why, when given. " +
  "Identify the renter by conversationId OR by renterName — a name is matched against the leasing " +
  "conversations (closed ones included); if it matches nobody or more than one, the tool returns the " +
  "candidates instead of guessing — list them and ask. The CRM closes the conversation (this is what " +
  "STOPS the post-tour cadence, the drip and every automated follow-up), writes who/why into the " +
  "transcript, and moves the LeadSimple card to 'Lost' with a note; read `leadsimple` in the result and " +
  "say what happened to the card (`stageDropped` means ResMan shows an application, so the card kept its " +
  "application stage and only got the note). Idempotent: an already-lost lead returns wasAlreadyClosed " +
  "true. Use record_tour_outcome FIRST when the person also said the renter toured / no-showed, then this. " +
  "Requires ffl-crm POST /api/v1/leasing/conversations/:id/close-lost and a key with scope leasing:write (or *).";
const CLOSE_LOST_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    reportedBy: {
      type: "string" as const,
      description: "The PERSON who decided, e.g. 'Mo Hashem' — the RingCentral sender unless they relayed someone else's decision. Required. Never an agent.",
    },
    reason: { type: "string" as const, description: "Their words for why, if given (e.g. \"doesn't really qualify\")." },
    conversationId: { type: "string" as const, description: "Leasing conversation id, when you have it." },
    renterName: {
      type: "string" as const,
      description: "The renter's name as the person wrote it (e.g. 'allannah', 'Aallannah Johnson'), when you have no id.",
    },
  },
  required: ["reportedBy"],
  additionalProperties: false,
};

async function closeLeadLost(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const reportedBy = typeof rawArgs.reportedBy === "string" ? rawArgs.reportedBy.trim() : "";
  if (!reportedBy) throw new Error("reportedBy is required — the name of the PERSON who decided.");
  if (/\b(ruckus|agent|assistant|claude|bot)\b/i.test(reportedBy)) {
    throw new Error("reportedBy must be a person, not an agent. Who decided this lead is lost?");
  }
  const reason = typeof rawArgs.reason === "string" ? rawArgs.reason.trim() : "";

  let conversationId = typeof rawArgs.conversationId === "string" ? rawArgs.conversationId.trim() : "";
  let matchedName: string | null = null;

  if (!conversationId) {
    const renterName = typeof rawArgs.renterName === "string" ? rawArgs.renterName.trim() : "";
    if (!renterName) throw new Error("Give conversationId or renterName.");
    // The list endpoint searches one field at a time, so query on the first
    // word and let the matcher settle the full name. Closed threads are
    // included on purpose: an opted-out renter can still be marked lost.
    const firstWord = renterName.split(/\s+/)[0];
    const list = await crmRequest<Array<{ id: string; firstName: string | null; lastName: string | null; stage?: string; closed?: boolean }>>(
      cfg,
      "GET",
      "/api/v1/leasing/conversations",
      { search: firstWord, closed: "true", limit: 50 },
    );
    if (!list.success) {
      throw new Error(`Could not search leasing conversations (HTTP ${list.statusCode}): ${list.error}`);
    }
    const rows = Array.isArray(list.data) ? list.data : [];
    const roster = rows.map((r) => ({
      conversationId: r.id,
      name: [r.firstName, r.lastName].filter(Boolean).join(" ") || null,
      stage: r.stage,
      closed: r.closed,
    }));
    const { match, candidates } = matchUnrecordedTour(renterName, roster);
    if (!match) {
      return {
        ok: false,
        reason: candidates.length === 0 ? "no_match" : "ambiguous",
        renterName,
        candidates: candidates.length > 0 ? candidates : roster,
        hint:
          candidates.length === 0
            ? "No leasing conversation matches that name. Show the person what you found (if anything) and ask which renter they mean."
            : "More than one conversation matches. Show the candidates (name + stage) and ask which one.",
      };
    }
    conversationId = match.conversationId;
    matchedName = match.name;
  }

  const resp = await crmRequest<Record<string, unknown>>(
    cfg,
    "POST",
    `/api/v1/leasing/conversations/${encodeURIComponent(conversationId)}/close-lost`,
    undefined,
    { reportedBy, ...(reason ? { reason } : {}) },
  );
  if (!resp.success) {
    throw new Error(
      `close-lost POST failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires POST /api/v1/leasing/conversations/:id/close-lost (ffl-crm) to be deployed " +
        "and the Bearer key to have scope leasing:write (or *).",
    );
  }
  return {
    ...(resp.data as Record<string, unknown>),
    ...(matchedName ? { matchedName } : {}),
    source: "native:/api/v1/leasing/conversations/:id/close-lost",
  };
}

// --- SMART TOOLS: get_office_closures / set_office_closure ---
// The lever Ruckus lacked on 2026-09-06 ("we're closed Monday for Labor Day —
// make sure the leasing agent doesn't book tours"). Cranbrook's AI leasing
// agent books tours through CALENDLY (cfa-tour), not ShowMojo; this records a
// closure in ffl-crm so the agent treats the day as closed, names tours already
// booked that day, and posts the record to RingCentral. The Calendly date
// override itself has no API and stays a human step — the tool says so.
const OFFICE_CLOSURES_TOOL_NAME = "get_office_closures";
const OFFICE_CLOSURES_TOOL_DESC =
  "Cranbrook Forest leasing office closures on record (holidays pre-loaded in code + any added at " +
  "runtime), read-only. Each upcoming closure lists the tours ALREADY booked that day (name, time, " +
  "contact) so someone can call to reschedule. Also returns the booking system (Calendly, event type " +
  "cfa-tour — Cranbrook does NOT use ShowMojo) and the one manual step a closure still needs (a " +
  "Calendly date override). No arguments. Requires ffl-crm GET " +
  "/api/v1/analytics/leasing-office-closures and Bearer scope properties:read (or *).";
const OFFICE_CLOSURES_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getOfficeClosures(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/leasing-office-closures");
  if (!resp.success) {
    throw new Error(
      `leasing-office-closures endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/leasing-office-closures (ffl-crm) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  return { ...(resp.data as Record<string, unknown>), source: "native:/api/v1/analytics/leasing-office-closures" };
}

const OFFICE_CLOSURE_SET_TOOL_NAME = "set_office_closure";
const OFFICE_CLOSURE_SET_TOOL_DESC =
  "Record (action='add') or lift (action='remove') a day the Cranbrook Forest leasing office is " +
  "closed — a holiday, a training day, weather. Adding makes the AI leasing agent treat that day as " +
  "closed immediately (it stops offering it, tells renters the next open day, and any Calendly " +
  "booking that lands on it is auto-escalated to a person), posts the record to the RingCentral " +
  "channel, and returns the tours ALREADY booked that day so someone can call them. date is " +
  "YYYY-MM-DD in America/Chicago — compute it from today's date, never guess; past dates are refused. " +
  "What this CANNOT do: block the day in Calendly itself (no API for that) — always tell the human " +
  "that step remains: Calendly → cfa-tour → Availability → Date overrides. Cranbrook tours are " +
  "Calendly, never ShowMojo. Requires ffl-crm POST /api/v1/analytics/leasing-office-closures and " +
  "Bearer scope properties:read (or *).";
const OFFICE_CLOSURE_SET_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    action: { type: "string" as const, enum: ["add", "remove"], description: "add a closure or remove a runtime one." },
    date: { type: "string" as const, description: "The closed day, YYYY-MM-DD (America/Chicago)." },
    reason: { type: "string" as const, description: "For add: why (e.g. 'Labor Day', 'staff training'). Shown to the team." },
    by: { type: "string" as const, description: "Who asked for it (e.g. 'Mo via Ruckus'). Optional." },
  },
  required: ["action", "date"],
  additionalProperties: false,
};

async function setOfficeClosure(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const action = rawArgs.action;
  const date = rawArgs.date;
  if (action !== "add" && action !== "remove") throw new Error('action must be "add" or "remove".');
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("date must be YYYY-MM-DD.");
  if (action === "add" && (typeof rawArgs.reason !== "string" || !rawArgs.reason.trim())) {
    throw new Error("reason is required when adding a closure.");
  }
  const resp = await crmRequest<Record<string, unknown>>(cfg, "POST", "/api/v1/analytics/leasing-office-closures", undefined, {
    action,
    date,
    reason: typeof rawArgs.reason === "string" ? rawArgs.reason : undefined,
    by: typeof rawArgs.by === "string" ? rawArgs.by : "Ruckus",
  });
  if (!resp.success) {
    throw new Error(
      `leasing-office-closures POST failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires POST /api/v1/analytics/leasing-office-closures (ffl-crm) to be deployed " +
        "and the Bearer key to have scope properties:read (or *).",
    );
  }
  return { ...(resp.data as Record<string, unknown>), source: "native:/api/v1/analytics/leasing-office-closures" };
}

// This reads /api/v1/analytics/cf-lead-numbers - no fallback. READ-ONLY.
const CF_LEADS_TOOL_NAME = "get_cf_lead_numbers";
const CF_LEADS_TOOL_DESC =
  "Smart server-side relay: returns the Cranbrook 'CF Leasing Leads' counts for the Company " +
  "Numbers 'CFA Leasing -> Leads' row - this_week (B35, Sunday-start), this_month (C35), " +
  "last_month (D35), new_30d (E35 = VestLaunch leads still in New Inquiry, created last 30 days) - " +
  "plus tours.cells for the Tours row (B36 this week, C36 this month, D36 last month; null => leave " +
  "B36:D36 blank). Computed by ffl-crm from VestLaunch's Cranbrook Rental Leads pipeline, every " +
  "source, minus test, staff, duplicate and spam leads - NOT LeadSimple. CRITICAL: response includes " +
  "`stale` - when stale=true the agent MUST NOT write any cell (write nothing + flag). Returns " +
  "{ cells, tours, stale, ct_date, today_ct, fetched_at_ct, definition }. " +
  "Source = /api/v1/analytics/cf-lead-numbers. No arguments. Read-only.";
const CF_LEADS_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getCfLeadNumbers(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/cf-lead-numbers");
  if (!resp.success) {
    throw new Error(
      `cf-lead-numbers endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/cf-lead-numbers (ffl-crm) to be deployed, the Bearer " +
        "key to have scope properties:read (or *).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).stale !== "boolean") {
    throw new Error("cf-lead-numbers endpoint returned an unexpected shape (no boolean stale flag).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/cf-lead-numbers" };
}

// --- SMART TOOL: get_ffl_sales_signups ---
// Thin-agent / smart-tools (D13). Returns FFL "Sales - Sign Ups" metrics (Company
// Numbers row 29, B29-E29) computed server-side. LOCKED with Mo 2026-06-10: a Sign Up
// = a WON landlord lead - a "Landlord Leads"-pipeline opportunity at SIGNED_CLIENT,
// counted in the period it SIGNED (signedAt -> closedAt -> stageChangedAt). Reads the
// native CRM endpoint /api/v1/analytics/ffl-sales-signups - no fallback. READ-ONLY.
const FFL_SIGNUPS_TOOL_NAME = "get_ffl_sales_signups";
const FFL_SIGNUPS_TOOL_DESC =
  "Smart server-side aggregation: returns FFL 'Sales - Sign Ups' metrics for Company Numbers " +
  "row 29 (B29-E29). A Sign Up = a WON landlord lead: a 'Landlord Leads'-pipeline opportunity " +
  "whose stage is SIGNED_CLIENT, counted in the period it SIGNED (signedAt, fallback closedAt, " +
  "fallback stageChangedAt; self-serve counts). Returns { this_week (B29), this_month (C29), " +
  "last_month (D29), quarter (E29), total_signed_all_time, signed_missing_dates, as_of, " +
  "window_bounds, cells, definition }. Windows = America/Chicago, week Sun-Sat - identical to " +
  "rows 26/27. Optional 'as_of' (YYYY-MM-DD). Source = /api/v1/analytics/ffl-sales-signups. Read-only.";
const FFL_SIGNUPS_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    as_of: {
      type: "string",
      description:
        "Optional reference date YYYY-MM-DD (America/Chicago). Windows computed as of the end " +
        "of that day. Defaults to the current time.",
    },
  },
  additionalProperties: false,
};

async function getFflSalesSignups(cfg: Cfg, args: Record<string, unknown>): Promise<unknown> {
  const asOf = typeof args.as_of === "string" ? args.as_of.trim() : "";
  const query: Record<string, unknown> = {};
  if (asOf) query.as_of = asOf;
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-sales-signups", query);
  if (!resp.success) {
    throw new Error(
      `ffl-sales-signups endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "This tool requires GET /api/v1/analytics/ffl-sales-signups (ffl-crm PR #586) to be deployed " +
        "and the Bearer key to have scope opportunities:read (or *).",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).this_week !== "number") {
    throw new Error("ffl-sales-signups endpoint returned an unexpected shape (no numeric this_week).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-sales-signups" };
}

// --- SMART TOOL: get_ffl_huddle_sales ---
// Morning-huddle sales brief (Mo 2026-06-10): server-composed notes block for
// Company Numbers H47 (H46 = header). READ-ONLY.
const FFL_HUDDLE_TOOL_NAME = "get_ffl_huddle_sales";
const FFL_HUDDLE_TOOL_DESC =
  "Morning-huddle sales brief for Company Numbers H46/H47: returns { h46_header, " +
  "h47_notes_block (write VERBATIM into H47), components { new_leads_24h, hot_email_opens_24h, " +
  "decision_pending } }. Contents: new landlord leads in the last 24h, HOT leads that opened " +
  "our emails in the last 24h (open counts + hours ago), decision-pending (only when > 0). " +
  "Source = /api/v1/analytics/ffl-huddle-sales (v2). No arguments. Read-only.";
const FFL_HUDDLE_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getFflHuddleSales(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-huddle-sales");
  if (!resp.success) {
    throw new Error(
      `ffl-huddle-sales endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "Requires GET /api/v1/analytics/ffl-huddle-sales (ffl-crm PR #588) deployed and scope opportunities:read.",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).h47_notes_block !== "string") {
    throw new Error("ffl-huddle-sales endpoint returned an unexpected shape (no h47_notes_block).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-huddle-sales" };
}

// --- SMART TOOL: get_ffl_huddle_appfolio ---
// Morning-huddle AppFolio brief (Mo 2026-06-10): server-composed notes block for
// Company Numbers H40/H41 — upcoming move-ins this+next week with deposit /
// first-month payment status. READ-ONLY.
const FFL_HUDAF_TOOL_NAME = "get_ffl_huddle_appfolio";
const FFL_HUDAF_TOOL_DESC =
  "Morning-huddle AppFolio brief for Company Numbers H40/H41: returns { h40_header, " +
  "h41_notes_block (write VERBATIM into H41), move_ins_this_week, move_ins_next_week, " +
  "charges_available, roster_coverage_complete, roster_review_items }. Contents: scheduled " +
  "move-ins this week and next week (Sun-Sat CT) with whether the household's billed move-in " +
  "charges are paid (AppFolio charge_detail matched by occupancy/property/unit), lease " +
  "countersignature, and AppFolio records needing review. 'payments UNKNOWN' means the charge " +
  "evidence could not be verified, not that the tenant did not pay. Source = /api/v1/analytics/ffl-huddle-appfolio. " +
  "No arguments. Read-only.";
const FFL_HUDAF_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {},
  additionalProperties: false,
};

async function getFflHuddleAppfolio(cfg: Cfg): Promise<unknown> {
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/analytics/ffl-huddle-appfolio");
  if (!resp.success) {
    throw new Error(
      `ffl-huddle-appfolio endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "The endpoint is deployed (ffl-crm src/app/api/v1/analytics/ffl-huddle-appfolio/route.ts); a 401/403 is the " +
        "API key or its properties:read scope, a 502 is the route refusing or AppFolio failing — read the error above.",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).h41_notes_block !== "string") {
    throw new Error("ffl-huddle-appfolio endpoint returned an unexpected shape (no h41_notes_block).");
  }
  return { ...(d as Record<string, unknown>), source: "native:/api/v1/analytics/ffl-huddle-appfolio" };
}

// --- SMART TOOL: appfolio_ledger ---
// Ruckus 2026-10-20: "owner charges reach me as a total only" + "tenant charges leave out
// moved out tenants". Wraps ffl-crm GET /api/v1/appfolio/ledger: owner bills by GL
// (bill_detail) + resident charges for EVERY tenant status (charge_detail). READ-ONLY.
const AF_LEDGER_TOOL_NAME = "appfolio_ledger";
const AF_LEDGER_TOOL_DESC =
  "AppFolio fee and charge lookup (READ-ONLY). Use it to answer 'how much / how many of fee X " +
  "were charged to owners or residents in a period', e.g. 'how many postage fees were charged " +
  "back to residents and owners this month?'. Owner side = AppFolio bills on owner ledgers by GL " +
  "account (5xxx = fees FFL bills owners: 5008 Mail / Shipping = postage at $7.20, 5070 Management " +
  "Fees, 5075 Leasing Fee, 5510 Repairs, 5650 Maintenance Coordination; 3030 = owner distributions; " +
  "3020 = owner contributions) plus owner contributions. Resident side = every tenant charge " +
  "INCLUDING moved out residents. Returns totals by GL per side (count, amount, paid; always " +
  "complete; count/amount = charges, refund_count/refund_amount = fees FFL credited back to the owner, " +
  "net_amount = what stuck) and the newest matching lines (date, side, kind, property, payer/payee, GL, " +
  "description, amount, paid). Filter with gl (GL number like '5008' or a GL name word) and/or q (word match " +
  "on description or GL name; use '|' for alternatives, e.g. 'postage|mail|certified'). " +
  "Default period = this month to date (Central). Zero matching lines means none were charged. " +
  "Source = /api/v1/appfolio/ledger.";
const AF_LEDGER_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    from: { type: "string" as const, description: "Start date YYYY-MM-DD. Default: first of this month." },
    to: { type: "string" as const, description: "End date YYYY-MM-DD. Default: today. Max range 366 days." },
    side: { type: "string" as const, enum: ["owner", "tenant", "both"], description: "owner, tenant (residents) or both (default)." },
    gl: { type: "string" as const, description: "GL account number ('5008') or GL name word ('mail'); '|' separates alternatives." },
    q: { type: "string" as const, description: "Word match on description or GL name, e.g. 'postage|mail|certified'." },
    property: { type: "string" as const, description: "Text match on the property name/address." },
    group_by: { type: "string" as const, enum: ["gl", "property", "none"], description: "Totals by GL (default, always included) or also by property." },
    limit: { type: "integer" as const, description: "Max lines returned (default 50, max 500; 0 = totals only)." },
  },
  additionalProperties: false,
};

async function getAppfolioLedger(cfg: Cfg, rawArgs: Record<string, unknown>): Promise<unknown> {
  const qs = new URLSearchParams();
  for (const k of ["from", "to", "side", "gl", "q", "property", "group_by"]) {
    const v = rawArgs[k];
    if (typeof v === "string" && v.trim()) qs.set(k, v.trim());
  }
  if (typeof rawArgs.limit === "number" && Number.isFinite(rawArgs.limit)) qs.set("limit", String(Math.trunc(rawArgs.limit)));
  const path = "/api/v1/appfolio/ledger" + (qs.toString() ? `?${qs}` : "");
  const resp = await crmRequest<Record<string, unknown>>(cfg, "GET", path);
  if (!resp.success) {
    throw new Error(
      `appfolio ledger endpoint failed (HTTP ${resp.statusCode}): ${resp.error}. ` +
        "Requires GET /api/v1/appfolio/ledger deployed and a key with properties:read.",
    );
  }
  const d = resp.data;
  if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).totals !== "object") {
    throw new Error("appfolio ledger endpoint returned an unexpected shape (no totals).");
  }
  return d;
}

// --- SMART TOOL: owner_billing ---
// Mo 2026-10-20: the weekly owner billing audit lives on VestLaunch Ops › Owner Billing; the team
// can tell Ruckus "don't charge X" instead of clicking. Wraps ffl-crm /api/v1/owner-billing.
// Never touches AppFolio: list reads the latest run; dont_charge / undo only change the list.
const OWNER_BILLING_TOOL_NAME = "owner_billing";
const OWNER_BILLING_TOOL_DESC =
  "FFL owner billing list (the weekly audit of owner fees vs management agreements; same list as " +
  "VestLaunch Ops > Owner Billing). action=list: open items to bill / credit / decide / fix, filtered " +
  "by q (address words) and bucket (missed=to bill, overcharge=to credit, exit=early exits to decide, " +
  "cleanup=fix in AppFolio); decided=true lists 'don't charge' decisions instead. " +
  "action=dont_charge: take an item off the list for good. Needs item_id (from list), reason (short, " +
  "e.g. 'Owner's agreement is different', 'Already billed another way', 'Courtesy, we're waiving it', " +
  "'Insurance or special project', 'Not our charge', or 'Other' with a note) and by (who asked). " +
  "scope='item' (just this item, default) or 'home' (never flag this kind of charge on this home again). " +
  "Only do this when a person in the chat clearly asked; confirm back what was removed. " +
  "action=undo: put a decision back (decision_id from list with decided=true). Billing needs no action: " +
  "items drop off on the next run once AppFolio shows the charge. Never changes AppFolio.";
const OWNER_BILLING_TOOL_SCHEMA = {
  type: "object" as const,
  properties: {
    action: { type: "string" as const, enum: ["list", "dont_charge", "undo"], description: "list (default), dont_charge or undo." },
    q: { type: "string" as const, description: "list: address words, e.g. 'marshall pond'." },
    bucket: { type: "string" as const, enum: ["missed", "overcharge", "exit", "cleanup"], description: "list: one section only." },
    decided: { type: "boolean" as const, description: "list: show don't charge decisions instead of open items." },
    limit: { type: "integer" as const, description: "list: max rows (default 30, max 200)." },
    item_id: { type: "string" as const, description: "dont_charge: the item_id from list." },
    scope: { type: "string" as const, enum: ["item", "home"], description: "dont_charge: item (default) or home." },
    reason: { type: "string" as const, description: "dont_charge: why (required)." },
    note: { type: "string" as const, description: "dont_charge: optional detail; required when reason is Other." },
    decision_id: { type: "string" as const, description: "undo: the decision_id from list with decided=true." },
    by: { type: "string" as const, description: "dont_charge / undo: the person who asked (first name)." },
  },
  additionalProperties: false,
};

async function ownerBilling(cfg: Cfg, a: Record<string, unknown>): Promise<unknown> {
  const str = (k: string) => (typeof a[k] === "string" && (a[k] as string).trim() ? (a[k] as string).trim() : undefined);
  const action = str("action") ?? "list";
  let resp: ApiResp<Record<string, unknown>>;
  if (action === "list") {
    const qs = new URLSearchParams();
    for (const k of ["q", "bucket"]) { const v = str(k); if (v) qs.set(k, v); }
    if (a.decided === true) qs.set("decided", "1");
    if (typeof a.limit === "number" && Number.isFinite(a.limit)) qs.set("limit", String(Math.trunc(a.limit)));
    resp = await crmRequest<Record<string, unknown>>(cfg, "GET", "/api/v1/owner-billing" + (qs.toString() ? `?${qs}` : ""));
  } else if (action === "dont_charge") {
    if (!str("item_id") || !str("reason")) throw new Error("dont_charge needs item_id and reason.");
    resp = await crmRequest<Record<string, unknown>>(cfg, "POST", "/api/v1/owner-billing", undefined, {
      item_id: str("item_id"), scope: str("scope") ?? "item", reason: str("reason"), note: str("note"), by: str("by"),
    });
  } else if (action === "undo") {
    if (!str("decision_id")) throw new Error("undo needs decision_id.");
    const qs = new URLSearchParams({ decision_id: str("decision_id")! });
    if (str("by")) qs.set("by", str("by")!);
    resp = await crmRequest<Record<string, unknown>>(cfg, "DELETE", `/api/v1/owner-billing?${qs}`);
  } else {
    throw new Error("action must be list, dont_charge or undo.");
  }
  if (!resp.success) throw new Error(`owner billing endpoint failed (HTTP ${resp.statusCode}): ${resp.error}`);
  return resp.data;
}

const VALID_METHODS: ReadonlyArray<HttpMethod> = ["GET", "POST", "PATCH", "DELETE", "PUT"];

async function buildServer(cfg: Cfg, toolFilter: Set<string> | null): Promise<Server> {
  const me = await crmRequest<{
    identity?: { scopes?: string[]; name?: string; email?: string };
    capabilities?: ManifestTool[];
  }>(
    cfg,
    "GET",
    "/api/v1/me",
  );
  if (!me.success) {
    const e = new Error(
      `Failed to load tool manifest from /api/v1/me (HTTP ${me.statusCode}): ${me.error}`,
    ) as Error & { statusCode?: number };
    e.statusCode = me.statusCode;
    throw e;
  }
  const data = me.data ?? {};
  const caps = Array.isArray(data.capabilities) ? data.capabilities : [];
  const scopes = data.identity?.scopes ?? [];
  const tools = caps.filter(
    (t): t is ManifestTool =>
      !!t &&
      typeof t.name === "string" &&
      typeof t.method === "string" &&
      VALID_METHODS.includes(t.method as HttpMethod) &&
      typeof t.path === "string" &&
      typeof t.scope === "string" &&
      typeof t.description === "string",
  );
  if (tools.length === 0) throw new Error("Manifest has 0 valid tools.");

  const defs: ToolDef[] = [];
  for (const t of tools) {
    if (toolFilter && !toolFilter.has(t.name)) continue;
    const d = buildToolDef(t, cfg, scopes);
    if (d) defs.push(d);
  }
  const byName = new Map<string, ToolDef>();
  for (const d of defs) byName.set(d.name, d);

  const includeCountTool = !toolFilter || toolFilter.has(COUNT_TOOL_NAME);
  const includeFflOccTool = !toolFilter || toolFilter.has(FFL_OCC_TOOL_NAME);
  const includeFflGuestCardTool = !toolFilter || toolFilter.has(FFL_GUESTCARD_TOOL_NAME);
  const includeFflRenTool = !toolFilter || toolFilter.has(FFL_REN_TOOL_NAME);
  const includeFflPlacementTool = !toolFilter || toolFilter.has(FFL_PLACEMENT_TOOL_NAME);
  const includeFflImportPlanTool = !toolFilter || toolFilter.has(FFL_IMPORT_PLAN_TOOL_NAME);
  const includeFflImportRunTool = !toolFilter || toolFilter.has(FFL_IMPORT_RUN_TOOL_NAME);
  const includeFflDelTool = !toolFilter || toolFilter.has(FFL_DEL_TOOL_NAME);
  const includeDelWorklistTool = !toolFilter || toolFilter.has(DEL_WORKLIST_TOOL_NAME);
  const includeFflHomesTool = !toolFilter || toolFilter.has(FFL_HOMES_TOOL_NAME);
  const includeFflOnboardingTool = !toolFilter || toolFilter.has(FFL_ONBOARDING_TOOL_NAME);
  const includeFflChurnTool = !toolFilter || toolFilter.has(FFL_CHURN_TOOL_NAME);
  const includeFflLeasingTool = !toolFilter || toolFilter.has(FFL_LEASING_TOOL_NAME);
  const includeFflSalesCallsTool = !toolFilter || toolFilter.has(FFL_SALES_TOOL_NAME);
  const includeCfaTool = !toolFilter || toolFilter.has(CFA_TOOL_NAME);
  const includeLeasingTriageTool = !toolFilter || toolFilter.has(LEASING_TRIAGE_TOOL_NAME);
  const includeLeasingTriageActTool = !toolFilter || toolFilter.has(LEASING_TRIAGE_ACT_TOOL_NAME);
  const includeTourOutcomeTool = !toolFilter || toolFilter.has(TOUR_OUTCOME_TOOL_NAME);
  const includeCloseLostTool = !toolFilter || toolFilter.has(CLOSE_LOST_TOOL_NAME);
  const includeOfficeClosuresTool = !toolFilter || toolFilter.has(OFFICE_CLOSURES_TOOL_NAME);
  const includeOfficeClosureSetTool = !toolFilter || toolFilter.has(OFFICE_CLOSURE_SET_TOOL_NAME);
  const includeCfLeadsTool = !toolFilter || toolFilter.has(CF_LEADS_TOOL_NAME);
  const includeSignupsTool = !toolFilter || toolFilter.has(FFL_SIGNUPS_TOOL_NAME);
  const includeHuddleTool = !toolFilter || toolFilter.has(FFL_HUDDLE_TOOL_NAME);
  const includeHudAfTool = !toolFilter || toolFilter.has(FFL_HUDAF_TOOL_NAME);
  const includeAfLedgerTool = !toolFilter || toolFilter.has(AF_LEDGER_TOOL_NAME);
  const includeOwnerBillingTool = !toolFilter || toolFilter.has(OWNER_BILLING_TOOL_NAME);
  // report_run_complete writes to the hub via the server's own key, so it is
  // exposed only to callers whose OWN key carries agent:write (or *).
  const includeRunCompleteTool =
    hasScope("agent:write", scopes) && (!toolFilter || toolFilter.has(RUN_COMPLETE_TOOL_NAME));

  // AppFolio entry-agent smart tools (Phase 3, owner onboarding). They proxy
  // a PRIVILEGED token (never the caller's key), so exposure requires BOTH:
  // the token configured here AND the caller's own key carrying agent:write
  // (or *) — the ?tools= filter is cosmetic and grants nothing.
  const appfolioAuthorized =
    appfolioEntryToolsEnabled() && hasScope(APPFOLIO_ENTRY_REQUIRED_SCOPE, scopes);
  const appfolioTools = appfolioAuthorized
    ? APPFOLIO_ENTRY_TOOLS.filter((t) => !toolFilter || toolFilter.has(t.name))
    : [];
  // Audit attribution for these tools comes from the AUTHENTICATED identity,
  // never from tool arguments (callers must not spoof the review history).
  const appfolioCallerIdentity = data.identity?.email || data.identity?.name || undefined;

  const server = new Server({ name: "vestlaunch-mcp", version: "0.1.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...defs.map((d) => ({ name: d.name, description: d.description, inputSchema: d.inputSchema })),
      ...(includeCountTool
        ? [{ name: COUNT_TOOL_NAME, description: COUNT_TOOL_DESC, inputSchema: COUNT_TOOL_SCHEMA }]
        : []),
      ...(includeFflOccTool
        ? [{ name: FFL_OCC_TOOL_NAME, description: FFL_OCC_TOOL_DESC, inputSchema: FFL_OCC_TOOL_SCHEMA }]
        : []),
      ...(includeFflGuestCardTool
        ? [{ name: FFL_GUESTCARD_TOOL_NAME, description: FFL_GUESTCARD_TOOL_DESC, inputSchema: FFL_GUESTCARD_TOOL_SCHEMA }]
        : []),
      ...(includeFflRenTool
        ? [{ name: FFL_REN_TOOL_NAME, description: FFL_REN_TOOL_DESC, inputSchema: FFL_REN_TOOL_SCHEMA }]
        : []),
      ...(includeFflPlacementTool
        ? [{ name: FFL_PLACEMENT_TOOL_NAME, description: FFL_PLACEMENT_TOOL_DESC, inputSchema: FFL_PLACEMENT_TOOL_SCHEMA }]
        : []),
      ...(includeFflImportPlanTool
        ? [{ name: FFL_IMPORT_PLAN_TOOL_NAME, description: FFL_IMPORT_PLAN_TOOL_DESC, inputSchema: FFL_IMPORT_PLAN_TOOL_SCHEMA }]
        : []),
      ...(includeFflImportRunTool
        ? [{ name: FFL_IMPORT_RUN_TOOL_NAME, description: FFL_IMPORT_RUN_TOOL_DESC, inputSchema: FFL_IMPORT_RUN_TOOL_SCHEMA }]
        : []),
      ...(includeFflDelTool
        ? [{ name: FFL_DEL_TOOL_NAME, description: FFL_DEL_TOOL_DESC, inputSchema: FFL_DEL_TOOL_SCHEMA }]
        : []),
      ...(includeDelWorklistTool
        ? [{ name: DEL_WORKLIST_TOOL_NAME, description: DEL_WORKLIST_TOOL_DESC, inputSchema: DEL_WORKLIST_TOOL_SCHEMA }]
        : []),
      ...(includeFflHomesTool
        ? [{ name: FFL_HOMES_TOOL_NAME, description: FFL_HOMES_TOOL_DESC, inputSchema: FFL_HOMES_TOOL_SCHEMA }]
        : []),
      ...(includeFflOnboardingTool
        ? [{ name: FFL_ONBOARDING_TOOL_NAME, description: FFL_ONBOARDING_TOOL_DESC, inputSchema: FFL_ONBOARDING_TOOL_SCHEMA }]
        : []),
      ...(includeFflChurnTool
        ? [{ name: FFL_CHURN_TOOL_NAME, description: FFL_CHURN_TOOL_DESC, inputSchema: FFL_CHURN_TOOL_SCHEMA }]
        : []),
      ...(includeFflLeasingTool
        ? [{ name: FFL_LEASING_TOOL_NAME, description: FFL_LEASING_TOOL_DESC, inputSchema: FFL_LEASING_TOOL_SCHEMA }]
        : []),
      ...(includeFflSalesCallsTool
        ? [{ name: FFL_SALES_TOOL_NAME, description: FFL_SALES_TOOL_DESC, inputSchema: FFL_SALES_TOOL_SCHEMA }]
        : []),
  ...(includeCfaTool
        ? [{ name: CFA_TOOL_NAME, description: CFA_TOOL_DESC, inputSchema: CFA_TOOL_SCHEMA }]
        : []),
      ...(includeLeasingTriageTool
        ? [{ name: LEASING_TRIAGE_TOOL_NAME, description: LEASING_TRIAGE_TOOL_DESC, inputSchema: LEASING_TRIAGE_TOOL_SCHEMA }]
        : []),
      ...(includeLeasingTriageActTool
        ? [{ name: LEASING_TRIAGE_ACT_TOOL_NAME, description: LEASING_TRIAGE_ACT_TOOL_DESC, inputSchema: LEASING_TRIAGE_ACT_TOOL_SCHEMA }]
        : []),
      ...(includeTourOutcomeTool
        ? [{ name: TOUR_OUTCOME_TOOL_NAME, description: TOUR_OUTCOME_TOOL_DESC, inputSchema: TOUR_OUTCOME_TOOL_SCHEMA }]
        : []),
      ...(includeCloseLostTool
        ? [{ name: CLOSE_LOST_TOOL_NAME, description: CLOSE_LOST_TOOL_DESC, inputSchema: CLOSE_LOST_TOOL_SCHEMA }]
        : []),
      ...(includeOfficeClosuresTool
        ? [{ name: OFFICE_CLOSURES_TOOL_NAME, description: OFFICE_CLOSURES_TOOL_DESC, inputSchema: OFFICE_CLOSURES_TOOL_SCHEMA }]
        : []),
      ...(includeOfficeClosureSetTool
        ? [{ name: OFFICE_CLOSURE_SET_TOOL_NAME, description: OFFICE_CLOSURE_SET_TOOL_DESC, inputSchema: OFFICE_CLOSURE_SET_TOOL_SCHEMA }]
        : []),
      ...(includeCfLeadsTool
        ? [{ name: CF_LEADS_TOOL_NAME, description: CF_LEADS_TOOL_DESC, inputSchema: CF_LEADS_TOOL_SCHEMA }]
        : []),
      ...(includeSignupsTool
        ? [{ name: FFL_SIGNUPS_TOOL_NAME, description: FFL_SIGNUPS_TOOL_DESC, inputSchema: FFL_SIGNUPS_TOOL_SCHEMA }]
        : []),
      ...(includeHuddleTool
        ? [{ name: FFL_HUDDLE_TOOL_NAME, description: FFL_HUDDLE_TOOL_DESC, inputSchema: FFL_HUDDLE_TOOL_SCHEMA }]
        : []),
      ...(includeHudAfTool
        ? [{ name: FFL_HUDAF_TOOL_NAME, description: FFL_HUDAF_TOOL_DESC, inputSchema: FFL_HUDAF_TOOL_SCHEMA }]
        : []),
      ...(includeAfLedgerTool
        ? [{ name: AF_LEDGER_TOOL_NAME, description: AF_LEDGER_TOOL_DESC, inputSchema: AF_LEDGER_TOOL_SCHEMA }]
        : []),
      ...(includeOwnerBillingTool
        ? [{ name: OWNER_BILLING_TOOL_NAME, description: OWNER_BILLING_TOOL_DESC, inputSchema: OWNER_BILLING_TOOL_SCHEMA }]
        : []),
      ...(includeRunCompleteTool
        ? [{ name: RUN_COMPLETE_TOOL_NAME, description: RUN_COMPLETE_TOOL_DESC, inputSchema: RUN_COMPLETE_TOOL_SCHEMA }]
        : []),
      ...appfolioTools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: rawArgs } = req.params;

    if (APPFOLIO_ENTRY_TOOL_NAMES.has(name)) {
      if (!appfolioTools.some((t) => t.name === name)) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await callAppfolioEntryTool(
          name,
          (rawArgs ?? {}) as Record<string, unknown>,
          appfolioCallerIdentity,
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Error invoking ${name}: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }

    if (name === RUN_COMPLETE_TOOL_NAME) {
      if (!includeRunCompleteTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await reportRunComplete((rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${RUN_COMPLETE_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === COUNT_TOOL_NAME) {
      if (!includeCountTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await countLandlordLeads(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${COUNT_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_OCC_TOOL_NAME) {
      if (!includeFflOccTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflOccupancy(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_OCC_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_GUESTCARD_TOOL_NAME) {
      if (!includeFflGuestCardTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflGuestCards(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_GUESTCARD_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_IMPORT_PLAN_TOOL_NAME) {
      if (!includeFflImportPlanTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflLeadsimpleImportPlan(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_IMPORT_PLAN_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_IMPORT_RUN_TOOL_NAME) {
      if (!includeFflImportRunTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await runFflLeadsimpleImport(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_IMPORT_RUN_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_PLACEMENT_TOOL_NAME) {
      if (!includeFflPlacementTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflLeadsimplePlacement(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_PLACEMENT_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_REN_TOOL_NAME) {
      if (!includeFflRenTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflRenewals(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_REN_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === DEL_WORKLIST_TOOL_NAME) {
      if (!includeDelWorklistTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getDelinquencyWorklist(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${DEL_WORKLIST_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_DEL_TOOL_NAME) {
      if (!includeFflDelTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflDelinquency(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_DEL_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_CHURN_TOOL_NAME) {
      if (!includeFflChurnTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const a = (rawArgs ?? {}) as { tier?: string; limit?: number; refresh?: boolean };
        const result = await getFflChurnRisk(cfg, a);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_CHURN_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_ONBOARDING_TOOL_NAME) {
      if (!includeFflOnboardingTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflOnboarding(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_ONBOARDING_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_HOMES_TOOL_NAME) {
      if (!includeFflHomesTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflHomes(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_HOMES_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_LEASING_TOOL_NAME) {
      if (!includeFflLeasingTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflLeasing(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_LEASING_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_SALES_TOOL_NAME) {
      if (!includeFflSalesCallsTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflSalesCalls(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_SALES_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === LEASING_TRIAGE_TOOL_NAME) {
      if (!includeLeasingTriageTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getLeasingTriage(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${LEASING_TRIAGE_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === LEASING_TRIAGE_ACT_TOOL_NAME) {
      if (!includeLeasingTriageActTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await actLeasingTriage(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${LEASING_TRIAGE_ACT_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === TOUR_OUTCOME_TOOL_NAME) {
      if (!includeTourOutcomeTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await recordTourOutcome(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${TOUR_OUTCOME_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === CLOSE_LOST_TOOL_NAME) {
      if (!includeCloseLostTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await closeLeadLost(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${CLOSE_LOST_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === OFFICE_CLOSURES_TOOL_NAME) {
      if (!includeOfficeClosuresTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getOfficeClosures(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${OFFICE_CLOSURES_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === OFFICE_CLOSURE_SET_TOOL_NAME) {
      if (!includeOfficeClosureSetTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await setOfficeClosure(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${OFFICE_CLOSURE_SET_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === CFA_TOOL_NAME) {
      if (!includeCfaTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getCfaNumbers(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${CFA_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === CF_LEADS_TOOL_NAME) {
      if (!includeCfLeadsTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getCfLeadNumbers(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${CF_LEADS_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_SIGNUPS_TOOL_NAME) {
      if (!includeSignupsTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflSalesSignups(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_SIGNUPS_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_HUDDLE_TOOL_NAME) {
      if (!includeHuddleTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflHuddleSales(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_HUDDLE_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === OWNER_BILLING_TOOL_NAME) {
      if (!includeOwnerBillingTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await ownerBilling(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${OWNER_BILLING_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === AF_LEDGER_TOOL_NAME) {
      if (!includeAfLedgerTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getAppfolioLedger(cfg, (rawArgs ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${AF_LEDGER_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    if (name === FFL_HUDAF_TOOL_NAME) {
      if (!includeHudAfTool) {
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        const result = await getFflHuddleAppfolio(cfg);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Error invoking ${FFL_HUDAF_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    }

    const def = byName.get(name);
    if (!def) {
      return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    }
    try {
      const result = await executeTool(cfg, def, (rawArgs ?? {}) as Record<string, unknown>);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Error invoking ${name}: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      };
    }
  });

  return server;
}

// ───────────────────────── HTTP handler ─────────────────────────
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function parseToolFilter(reqUrl: string | undefined): Set<string> | null {
  if (!reqUrl) return null;
  try {
    const u = new URL(reqUrl, "http://localhost");
    const raw = u.searchParams.get("tools");
    if (!raw) return null;
    const names = raw.split(",").map((s) => s.trim()).filter(Boolean);
    return names.length > 0 ? new Set(names) : null;
  } catch {
    return null;
  }
}

// ───────────────────────── OAuth (resource server) ─────────────────────────
// This server VERIFIES WorkOS-issued access tokens; it never issues them.
// WorkOS AuthKit is the authorization server (login/consent/tokens).

/** AuthKit domain that runs login/consent and issues tokens, e.g. https://x.authkit.app */
function authkitDomain(): string {
  return (process.env.WORKOS_AUTHKIT_DOMAIN ?? "").trim().replace(/\/+$/, "");
}

/**
 * Public URL of THIS resource, echoed to clients in the 401 challenge.
 *
 * MUST be a stable, publicly reachable host. VERCEL_URL is the per-deployment
 * hostname (vestlaunch-<hash>-<scope>.vercel.app), and this project has Vercel
 * SSO protection set to "all except custom domains" — so a client following
 * that URL for OAuth discovery is 302'd to a Vercel login wall and the connect
 * fails. Existing sessions survive on their token and never notice; the break
 * only shows up on the next reconnect, which is what every redeploy forces.
 *
 * Order: explicit override, then Vercel's stable production domain, then the
 * per-deployment host as a last resort, then a hardcoded fallback.
 */
function resourceMetadataUrl(): string {
  const explicit = (process.env.MCP_RESOURCE_URL ?? "").trim().replace(/\/+$/, "");
  const productionHost = (process.env.VERCEL_PROJECT_PRODUCTION_URL ?? "").trim();
  const base = explicit
    ? explicit.replace(/\/api\/mcp$/, "")
    : productionHost
      ? `https://${productionHost}`
      : process.env.VERCEL_URL
        ? `https://${process.env.VERCEL_URL}`
        : "https://vestlaunch-mcp.vercel.app";
  return `${base}/.well-known/oauth-protected-resource`;
}

/**
 * Send an RFC 6750 / RFC 9728 401 that points the client at our discovery doc.
 * This is what makes Claude Desktop's "Connect" button start the login flow.
 */
function sendUnauthorized(res: ServerResponse, message = "Unauthorized"): void {
  res.setHeader(
    "www-authenticate",
    `Bearer resource_metadata="${resourceMetadataUrl()}"`,
  );
  sendJson(res, 401, { jsonrpc: "2.0", error: { code: -32001, message }, id: null });
}

// Cache the AuthKit metadata document + its JWKS across warm invocations.
type AsMetadata = { issuer: string; jwks_uri: string; userinfo_endpoint?: string };
let asMetaCache: { at: number; meta: AsMetadata } | null = null;
let jwksCache: { uri: string; jwks: ReturnType<typeof createRemoteJWKSet> } | null = null;
const AS_META_TTL_MS = 60 * 60 * 1000; // 1h

async function getAsMetadata(): Promise<AsMetadata> {
  const domain = authkitDomain();
  if (!domain) throw new Error("WORKOS_AUTHKIT_DOMAIN is not set");
  if (asMetaCache && Date.now() - asMetaCache.at < AS_META_TTL_MS) return asMetaCache.meta;
  const url = `${domain}/.well-known/oauth-authorization-server`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`AuthKit metadata fetch failed (${r.status})`);
  const meta = (await r.json()) as AsMetadata;
  if (!meta.issuer || !meta.jwks_uri) throw new Error("AuthKit metadata missing issuer/jwks_uri");
  asMetaCache = { at: Date.now(), meta };
  return meta;
}

function jwksFor(uri: string): ReturnType<typeof createRemoteJWKSet> {
  if (jwksCache && jwksCache.uri === uri) return jwksCache.jwks;
  const jwks = createRemoteJWKSet(new URL(uri));
  jwksCache = { uri, jwks };
  return jwks;
}

type Identity = { email?: string; sub?: string };

/**
 * Verify a WorkOS access token against AuthKit's JWKS and return the identity.
 * Throws if the token is invalid/expired. NOTE: audience (`aud`) is intentionally
 * not enforced for launch — safe here because we never forward this token to the
 * CRM and always resolve identity -> our own CRM key. TODO: bind + check `aud`.
 */
async function verifyWorkosToken(token: string): Promise<Identity> {
  const meta = await getAsMetadata();
  const jwks = jwksFor(meta.jwks_uri);
  const { payload } = await jwtVerify(token, jwks, { issuer: meta.issuer });
  let email = typeof payload.email === "string" ? payload.email : undefined;
  const sub = typeof payload.sub === "string" ? payload.sub : undefined;
  // Some access tokens omit email; fall back to the userinfo endpoint.
  if (!email && meta.userinfo_endpoint) {
    try {
      const r = await fetch(meta.userinfo_endpoint, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (r.ok) {
        const info = (await r.json()) as { email?: unknown };
        if (typeof info.email === "string") email = info.email;
      }
    } catch {
      /* userinfo is best-effort; identity by sub still works if mapped */
    }
  }
  return { email, sub };
}

/**
 * Map a verified identity to that person's CRM key using MCP_USER_KEY_MAP
 * (a one-line JSON object of loginEmail -> ffl_live_ key, with optional
 * sub -> key entries). Returns undefined if the person isn't provisioned.
 */
function crmKeyForIdentity(id: Identity): string | undefined {
  const raw = (process.env.MCP_USER_KEY_MAP ?? "").trim();
  if (!raw) return undefined;
  let map: Record<string, string>;
  try {
    map = JSON.parse(raw) as Record<string, string>;
  } catch {
    return undefined;
  }
  const byEmail = id.email
    ? map[id.email] ?? map[id.email.toLowerCase()]
    : undefined;
  if (byEmail) return byEmail;
  return id.sub ? map[id.sub] : undefined;
}

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  const authHeader = req.headers["authorization"];
  const bearer =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : "";
  const legacyToken = (process.env.MCP_BEARER_TOKEN ?? "").trim();

  let perUserApiKey: string | undefined;
  let oauthUnwrapped = false;
  if (legacyToken && bearer === legacyToken) {
    perUserApiKey = undefined; // legacy shared-token mode (env VESTLAUNCH_API_KEY)
  } else if (bearer.startsWith(CRM_KEY_PREFIX)) {
    perUserApiKey = bearer; // per-user CRM key; validated by /api/v1/me below
  } else if (bearer) {
    // Primary path: an access token minted by OUR self-hosted OAuth server
    // (this is what Claude Desktop's "Connect" flow returns). The token is an
    // encrypted JWE that carries the user's CRM key. Decrypt it and use that key.
    let ownKey: string | undefined;
    try {
      ownKey = (await readAccessToken(bearer)).crmKey;
    } catch {
      ownKey = undefined;
    }
    if (ownKey) {
      perUserApiKey = ownKey;
      oauthUnwrapped = true;
    } else if (authkitDomain()) {
      // Legacy fallback: a WorkOS access token from the old sign-in flow.
      // Verify -> map identity to a CRM key. Only active if WorkOS is configured.
      let identity: Identity;
      try {
        identity = await verifyWorkosToken(bearer);
      } catch {
        logMcpCredentialClass("rejected");
        sendUnauthorized(res, "Invalid or expired sign-in token");
        return;
      }
      const mapped = crmKeyForIdentity(identity);
      if (!mapped) {
        // Authenticated, but no CRM access provisioned for this person.
        logMcpCredentialClass("rejected");
        sendJson(res, 403, {
          jsonrpc: "2.0",
          error: {
            code: -32003,
            message:
              "Signed in, but no CRM access is provisioned for your account yet. Ask the VestLaunch owner to add you.",
          },
          id: null,
        });
        return;
      }
      perUserApiKey = mapped;
      oauthUnwrapped = true;
    } else {
      // Token isn't one of ours and WorkOS isn't configured — reject.
      logMcpCredentialClass("rejected");
      sendUnauthorized(res, "Invalid or expired sign-in token");
      return;
    }
  } else {
    // No usable credential — challenge the client to start the sign-in flow.
    logMcpCredentialClass("rejected");
    sendUnauthorized(res);
    return;
  }

  logMcpCredentialClass(
    classifyPresentedCredential({
      bearer,
      legacyToken,
      crmKeyPrefix: CRM_KEY_PREFIX,
      oauthUnwrapped,
    }),
  );

  const toolFilter = parseToolFilter(req.url);

  let server: Server;
  try {
    server = await buildServer(loadCfg(perUserApiKey), toolFilter);
  } catch (err) {
    const status = (err as { statusCode?: number })?.statusCode;
    if (perUserApiKey && (status === 401 || status === 403)) {
      sendJson(res, 401, {
        jsonrpc: "2.0",
        error: { code: -32001, message: "Invalid or revoked API key" },
        id: null,
      });
      return;
    }
    sendJson(res, 500, {
      jsonrpc: "2.0",
      error: { code: -32002, message: `MCP server init failed: ${err instanceof Error ? err.message : String(err)}` },
      id: null,
    });
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
