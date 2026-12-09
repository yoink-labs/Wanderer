/**
 * POST /v1/cli  {name, arguments} -> tool result (the CLI's transport).
 * POST /mcp     MCP Streamable HTTP, stateless, JSON responses (any MCP client
 *               with a bearer token; `wanderer mcp` bridges stdio to it).
 * Both run the same `operate`, so a tool behaves identically on either.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import version from "../../../cli/release/version.json";
import { instructions, serverTools } from "../../../cli/lib/catalog.mjs";
import { ApiError, json } from "../http";
import type { Dispatch, User } from "../index";
import { operate } from "./operations";

const TOOL_REQUEST_LIMIT = 6_000_000;

interface RouteEnv {
  MEDIA: R2Bucket;
  APP_SHARE_BASE_URL?: string;
  WEB_ORIGINS?: string;
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > TOOL_REQUEST_LIMIT) throw new ApiError(413, "payload_too_large", "That request is too large.");
  try {
    const value = JSON.parse(text || "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // fall through
  }
  throw new ApiError(400, "invalid_json", "Send {\"name\": TOOL, \"arguments\": {...}}.");
}

/** MCP content for a tool result: image content for files_get on images, text + structuredContent otherwise. */
export function toolContent(name: string, result: unknown) {
  if (name === "files_get" && result && typeof result === "object" && "data_base64" in result) {
    const { data_base64, ...rest } = result as Record<string, unknown>;
    return {
      content: [
        { type: "image" as const, data: String(data_base64), mimeType: String(rest.mime_type ?? "image/jpeg") },
        { type: "text" as const, text: JSON.stringify(rest) },
      ],
      structuredContent: rest,
    };
  }
  const structured = result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : { items: result };
  return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: structured };
}

function trustedOrigin(request: Request, env: RouteEnv): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  if (origin === new URL(request.url).origin) return true;
  const allowed = (env.WEB_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  return allowed.includes(origin);
}

export async function cliRoute(request: Request, env: RouteEnv, user: User, call: Dispatch): Promise<Response> {
  if (new URL(request.url).pathname === "/v1/cli") {
    const { name, arguments: args } = await readBody(request);
    if (typeof name !== "string") throw new ApiError(400, "missing_tool", "Name a tool.");
    return json(await operate(name, args ?? {}, env, user, call));
  }

  // Browsers on another site must not drive a signed-in user's tools.
  if (!trustedOrigin(request, env)) throw new ApiError(403, "untrusted_origin", "Untrusted origin.");
  const server = new Server(
    { name: "wanderer", version },
    { capabilities: { tools: {} }, instructions, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: serverTools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      return toolContent(params.name, await operate(params.name, params.arguments ?? {}, env, user, call));
    } catch (error) {
      if (!(error instanceof ApiError)) {
        console.error("tool_failed", params.name, error instanceof Error ? error.message : "unknown");
        return { isError: true, content: [{ type: "text" as const, text: "Wanderer could not complete that request. Try again." }] };
      }
      const detail = error.details?.candidates ? ` Candidates: ${JSON.stringify(error.details.candidates)}` : "";
      return { isError: true, content: [{ type: "text" as const, text: `${error.message}${detail} (${error.code}, HTTP ${error.status})` }] };
    }
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
