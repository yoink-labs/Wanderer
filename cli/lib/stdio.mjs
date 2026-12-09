// `wanderer mcp`: newline-delimited JSON-RPC on stdio <-> POST /mcp.
// The bridge adds what only a local process can do: documents_read (local
// parsing) and {path} file arguments, uploaded through the REST route first.
// Paths here come from an assistant, so they are untrusted: documents and
// images only, nothing hidden, nothing from the CLI's own config folder.
// stdout carries MCP messages only; diagnostics go to stderr.
import { createInterface } from 'node:readline';
import { tools } from './catalog.mjs';
import { readDocument } from './documents/index.mjs';
import { hasLocalFiles, resolveFileArgs } from './files.mjs';

const localTools = tools.filter(tool => tool.local).map(({ local, ...tool }) => tool);
const readOnly = new Map(tools.map(tool => [tool.name, tool.annotations.readOnlyHint]));

export async function tripResolver(c, ref) {
  if (typeof ref !== 'string') throw new Error('Name a trip.');
  const trip = await c.request('/v1/cli', { json: { name: 'trips_show', arguments: { trip: ref } }, write: false });
  return trip.id;
}

/** Handles one message; returns the reply (or undefined for notifications). */
async function handle(c, message, state) {
  const id = message?.id;
  const reply = result => (id === undefined ? undefined : { jsonrpc: '2.0', id, result });
  const failure = (code, text) => (id === undefined ? undefined : { jsonrpc: '2.0', id, error: { code, message: text } });
  try {
    if (message?.method === 'tools/call' && localTools.some(t => t.name === message.params?.name)) {
      try {
        const result = await readDocument(String(message.params?.arguments?.path ?? ''), { trusted: false });
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
      } catch (error) {
        return reply({ isError: true, content: [{ type: 'text', text: error.message }] });
      }
    }
    let outgoing = message;
    if (message?.method === 'tools/call' && hasLocalFiles(message.params?.arguments)) {
      try {
        const args = await resolveFileArgs(c, message.params.name, message.params.arguments, ref => tripResolver(c, ref), { trusted: false });
        outgoing = { ...message, params: { ...message.params, arguments: args } };
      } catch (error) {
        return reply({ isError: true, content: [{ type: 'text', text: 'Could not upload the file: ' + error.message }] });
      }
    }
    const write = message?.method === 'tools/call' && readOnly.get(message.params?.name) !== true;
    const response = await c.request('/mcp', {
      json: outgoing,
      write,
      headers: { accept: 'application/json, text/event-stream', ...(state.version ? { 'mcp-protocol-version': state.version } : {}) },
    });
    if (message?.method === 'initialize' && response?.result) state.version = response.result.protocolVersion;
    if (message?.method === 'tools/list' && response?.result?.tools) {
      response.result.tools = [...response.result.tools, ...localTools];
    }
    return response === '' ? undefined : response;
  } catch (error) {
    return failure(-32000, error.message);
  }
}

export async function serve(c, input = process.stdin, output = process.stdout) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const state = {};
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); }
    catch {
      output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }) + '\n');
      continue;
    }
    const answer = await handle(c, message, state);
    if (answer !== undefined) output.write(JSON.stringify(answer) + '\n');
  }
}
