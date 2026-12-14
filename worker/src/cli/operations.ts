/**
 * Tool name -> handler. Every handler talks to Wanderer only through the REST
 * routes, run in-process as the authenticated caller (`Dispatch`), so a tool
 * gets exactly the trip permission checks, validation and token scope rules
 * the matching REST call would. Handlers add name resolution, local times,
 * previews for destructive changes and compact, readable results.
 *
 * This file holds the request context (`Ctx`), `operate` and `apply`; the
 * handlers live in ./handlers by domain, the money maths in ./money, files in
 * ./upload and exports in ./export.
 */
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types";
import { serverTools } from "../../../cli/lib/catalog.mjs";
import { ApiError } from "../http";
import type { Dispatch, DispatchInit, User } from "../index";
import { accountHandlers } from "./handlers/account";
import { bookingHandlers } from "./handlers/bookings";
import { fileHandlers } from "./handlers/files";
import { moneyHandlers } from "./handlers/money";
import { peopleHandlers } from "./handlers/people";
import { placeHandlers } from "./handlers/places";
import { tripHandlers } from "./handlers/trips";
import { pickTrip, type Row } from "./resolve";
import type { Bundle, Handler } from "./shared";

export interface OpsEnv {
  DB: D1Database;
  MEDIA: R2Bucket;
  APP_SHARE_BASE_URL?: string;
}

const provider = new CfWorkerJsonSchemaValidator();
const validators = new Map(
  serverTools.map((tool) => [tool.name, provider.getValidator<Row>(tool.inputSchema as JsonSchemaType)]),
);
const toolByName = new Map(serverTools.map((tool) => [tool.name, tool]));

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

/**
 * Reads shared by every tool in one request. `apply` passes one session to
 * all of its steps, so ten steps on one trip load the trip list once and the
 * bundle again only after a write.
 */
interface Session {
  trips: Row[] | null;
  bundles: Map<string, Bundle>;
}
const newSession = (): Session => ({ trips: null, bundles: new Map() });

/** Writes that change what GET /v1/trips returns (titles, dates, sharing, membership). */
const TRIP_LIST_WRITE = /^\/v1\/trips(\/[^/]+(\/share-link|\/days\/insert|\/days\/[^/]+\/remove)?)?$/;

export class Ctx {
  plan: { method: string; path: string; body?: unknown; headers?: Record<string, string> }[] = [];

  constructor(
    readonly name: string,
    readonly a: Row,
    readonly env: OpsEnv,
    readonly user: User,
    readonly call: Dispatch,
    private readonly session: Session = newSession(),
  ) {}

  get dry(): boolean {
    return this.a.dry_run === true;
  }

  /** Any non-GET (a write, an upload) drops the cached reads it may change. */
  async request<T = any>(method: string, path: string, init: DispatchInit = {}): Promise<T> {
    if (method !== "GET") {
      this.session.bundles.clear();
      if (TRIP_LIST_WRITE.test(path)) this.session.trips = null;
    }
    const response = await this.call(method, path, init);
    const text = await response.text();
    let body: any = undefined;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const error = body?.error ?? {};
      const { code, message, ...details } = error;
      throw new ApiError(response.status, code ?? "request_failed", message ?? `Request failed (${response.status}).`, details);
    }
    return body as T;
  }

  get<T = any>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  /** A write. Under dry_run it is recorded, not sent. */
  async write<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    if (this.dry) {
      this.plan.push({ method, path, ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) });
      return { id: "(dry-run)", ...(body && typeof body === "object" && !Array.isArray(body) ? body : {}) } as T;
    }
    return this.request<T>(method, path, { body, headers });
  }

  async trips(): Promise<Row[]> {
    this.session.trips ??= await this.get<Row[]>("/v1/trips");
    return this.session.trips;
  }

  async tripId(ref = this.a.trip): Promise<string> {
    if (typeof ref !== "string") throw new ApiError(400, "missing_trip", "Name a trip (or run `wanderer use TRIP`).");
    return String(pickTrip(await this.trips(), ref, new Date().toISOString().slice(0, 10)).id);
  }

  async bundle(): Promise<Bundle> {
    const id = await this.tripId();
    let bundle = this.session.bundles.get(id);
    if (!bundle) {
      bundle = await this.get<Bundle>(`/v1/trips/${id}/bundle`);
      bundle.attachments ??= [];
      for (const expense of bundle.expenses) if (expense.subcategory) expense.category = expense.subcategory;
      this.session.bundles.set(id, bundle);
    }
    return bundle;
  }

  base(b: Bundle): string {
    return `/v1/trips/${b.trip.id}`;
  }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function registry(...groups: Record<string, Handler>[]): Record<string, Handler> {
  const merged: Record<string, Handler> = {};
  for (const group of groups) {
    for (const [name, handler] of Object.entries(group)) {
      if (merged[name]) throw new Error(`Tool handler "${name}" is defined twice.`);
      merged[name] = handler;
    }
  }
  return merged;
}

const handlers = registry(accountHandlers, tripHandlers, placeHandlers, bookingHandlers, moneyHandlers, fileHandlers, peopleHandlers);

/** Every catalog tool except local-only ones must have a handler. */
export const missingHandlers = serverTools.map((tool) => tool.name).filter((name) => name !== "apply" && !handlers[name]);

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function substitute(value: unknown, results: unknown[]): unknown {
  if (typeof value === "string") {
    const match = value.match(/^\$(\d+)((?:\.[\w-]+)*)$/);
    if (!match) return value;
    let current: any = results[Number(match[1]) - 1];
    if (current === undefined) throw new ApiError(400, "invalid_reference", `${value} refers to a step that has not run.`);
    for (const key of match[2].split(".").filter(Boolean)) current = current?.[key];
    if (current === undefined || current === null) throw new ApiError(400, "invalid_reference", `${value} is empty.`);
    return current;
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, results));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, results)]));
  return value;
}

async function applySteps(a: Row, env: OpsEnv, user: User, call: Dispatch) {
  const session = newSession();
  const results: unknown[] = [];
  const steps: Row[] = [];
  for (const [index, step] of (a.steps as Row[]).entries()) {
    if (step.tool === "apply") throw new ApiError(400, "invalid_step", "apply cannot contain apply.");
    try {
      const args = substitute(step.arguments ?? {}, results) as Row;
      if (a.dry_run && toolByName.get(step.tool)?.annotations.readOnlyHint === false) args.dry_run = true;
      const result = await run(step.tool, args, env, user, call, session);
      results.push(result);
      steps.push({ step: index + 1, tool: step.tool, ok: true, result });
    } catch (error) {
      const failure = error instanceof ApiError
        ? { code: error.code, message: error.message, ...error.details }
        : { code: "internal_error", message: "Something went wrong." };
      steps.push({ step: index + 1, tool: step.tool, ok: false, error: failure });
      return { completed: index, failed_step: index + 1, steps };
    }
  }
  return { completed: steps.length, steps };
}

/** Validates, checks token scope, then runs one tool. */
async function run(name: string, input: unknown, env: OpsEnv, user: User, call: Dispatch, session?: Session): Promise<unknown> {
  const tool = toolByName.get(name);
  const validate = validators.get(name);
  if (!tool || !validate) throw new ApiError(404, "unknown_tool", `Unknown Wanderer tool "${name}".`);
  const checked = validate(input ?? {});
  if (!checked.valid) throw new ApiError(400, "invalid_arguments", checked.errorMessage ?? "Invalid arguments.");
  // apply checks each step on its own, so a read token can batch reads.
  if (user.device?.scope === "read" && !tool.annotations.readOnlyHint && name !== "apply") {
    throw new ApiError(403, "read_only_token", "This token is read-only. Ask the owner for a write token.");
  }
  const a = checked.data;
  if (name === "apply") return applySteps(a, env, user, call);
  const ctx = new Ctx(name, a, env, user, call, session);
  const result = await handlers[name](ctx, a);
  if (ctx.dry) return { dry_run: true, requests: ctx.plan, result };
  return result;
}

export function operate(name: string, input: unknown, env: OpsEnv, user: User, call: Dispatch): Promise<unknown> {
  return run(name, input, env, user, call);
}
