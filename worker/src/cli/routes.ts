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
import { ApiError, DEFAULT_WEB_ORIGINS, canonicalPath, configuredOrigins, isRecord, json, readJson } from "../http";
import type { Dispatch, User } from "../index";
import { operate, type OpsEnv } from "./operations";

/** One tool call: room for one inline file (content_base64 is at most 1 MiB decoded) plus its arguments. */
const TOOL_REQUEST_LIMIT = 2 * 1024 * 1024;

interface RouteEnv extends OpsEnv {
  WEB_ORIGINS?: string;
}

/** MCP content for a tool result: image content for files_get on images, text + structuredContent otherwise. */
function toolContent(name: string, result: unknown) {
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

/** No Origin (CLI, servers), the API itself, the web app's default origins, or WEB_ORIGINS. */
function trustedOrigin(request: Request, env: RouteEnv): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  if (origin === new URL(request.url).origin) return true;
  return DEFAULT_WEB_ORIGINS.includes(origin) || configuredOrigins(env).includes(origin);
}

export async function cliRoute(request: Request, env: RouteEnv, user: User, call: Dispatch): Promise<Response> {
  if (canonicalPath(new URL(request.url).pathname) === "/v1/cli") {
    const body = await readJson<unknown>(request, { limit: TOOL_REQUEST_LIMIT, optional: true }).catch((error) => {
      if (error instanceof ApiError && error.code === "invalid_json") {
        throw new ApiError(400, "invalid_json", "Send {\"name\": TOOL, \"arguments\": {...}}.");
      }
      throw error;
    });
    if (!isRecord(body)) throw new ApiError(400, "invalid_json", "Send {\"name\": TOOL, \"arguments\": {...}}.");
    const { name, arguments: args } = body;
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
    // Checked from Content-Length first, then while streaming the body.
    maxRequestBodySize: TOOL_REQUEST_LIMIT,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
