import worker from "../src/index";
import { env } from "cloudflare:test";
import { expect } from "vitest";

export const BASE = "https://api.test";

export function token(sub: string): string {
  return `test:${sub}`;
}

interface CallOptions {
  token?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
  rawBody?: BodyInit;
  /** Count D1 queries (a batch is one round trip) made while handling this request. */
  queries?: { count: number };
}

/**
 * A D1 binding that counts round trips: each first/all/run/raw on a
 * statement, each batch, each exec. Workers Free allows 50 per invocation.
 */
function countingDb(db: D1Database, counter: { count: number }): D1Database {
  const raw = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        if (prop === "first" || prop === "all" || prop === "run" || prop === "raw") {
          return (...args: unknown[]) => {
            counter.count += 1;
            return (target[prop] as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    raw.set(proxy, statement);
    return proxy;
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          counter.count += 1;
          return target.batch(statements.map((statement) => raw.get(statement) ?? statement));
        };
      }
      if (prop === "exec") {
        return (sql: string) => {
          counter.count += 1;
          return target.exec(sql);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function call(
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<Response> {
  const headers = new Headers(options.headers ?? {});
  if (options.token !== null) {
    headers.set("authorization", `Bearer ${options.token ?? token("user_a")}`);
  }
  let body: BodyInit | undefined = options.rawBody;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  }
  const request = new Request(`${BASE}${path}`, { method, headers, body });
  const bindings = options.queries ? { ...env, DB: countingDb(env.DB, options.queries) } : env;
  return worker.fetch(request, bindings as unknown as Parameters<typeof worker.fetch>[1]);
}

export async function json<T = any>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

export async function createTrip(owner: string): Promise<{ id: string; [key: string]: any }> {
  const response = await call("POST", "/v1/trips", {
    token: token(owner),
    body: {
      title: "Lisbon in November",
      destination: "Lisbon, Portugal",
      start_date: "2026-11-12",
      end_date: "2026-11-16",
      timezone: "Europe/Lisbon",
    },
  });
  if (response.status !== 201) {
    throw new Error(`createTrip failed: ${response.status} ${await response.text()}`);
  }
  return json(response);
}

export async function addMember(tripId: string, userId: string, role = "editor"): Promise<void> {
  await env.DB.prepare("INSERT INTO trip_members (trip_id, user_id, role) VALUES (?, ?, ?)")
    .bind(tripId, userId, role)
    .run();
}

/** Creates a profile row and returns its id, without going through a request. */
export async function seedProfile(sub: string, email: string | null = null): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO profiles (id, email, display_name) VALUES (?, ?, ?)").bind(id, email, sub),
    env.DB.prepare("INSERT INTO identities (clerk_sub, profile_id, email) VALUES (?, ?, ?)").bind(sub, id, email),
  ]);
  return id;
}

/** Signs a CLI device in as `sub` through the device flow and returns its wnd_ token. */
export async function login(sub: string, scope?: "read" | "write"): Promise<string> {
  const pending = await json(await call("POST", "/v1/device/start", { token: null, body: { name: "Test laptop", ...(scope ? { scope } : {}) } }));
  const approved = await call("POST", "/v1/device/approve", { token: token(sub), body: { code: pending.code } });
  expect(approved.status).toBe(200);
  return (await json(await call("POST", "/v1/device/poll", { token: null, body: { device: pending.device } }))).token;
}
