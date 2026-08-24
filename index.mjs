#!/usr/bin/env node
// Resilient stdio<->SSE MCP bridge for the Obsidian local REST API/MCP plugin.
//
// Downstream (Claude Code side): a plain MCP Server over stdio. This process
// must NEVER exit or crash because of upstream (Obsidian) problems - stdout is
// a pure JSON-RPC channel to Claude Code and must stay alive for the whole
// Claude Code session.
//
// Upstream (Obsidian side): an MCP Client over SSE, connecting to Obsidian's
// local REST API/MCP plugin (only reachable while Obsidian itself is open).
// Maintains its own infinite reconnect loop: on failure or disconnect, wait a
// few seconds and try again, forever, for as long as this process is alive.
//
// All status/log output goes to stderr only. Never write anything but JSON-RPC
// to stdout.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';

const UPSTREAM_URL = process.env.OBSIDIAN_MCP_URL || 'http://localhost:22360/sse';
const RECONNECT_DELAY_MS = 3000;
const UNAVAILABLE_MESSAGE =
  'Obsidian сейчас не запущен - откройте приложение, соединение восстановится автоматически в течение нескольких секунд.';

function log(...args) {
  const ts = new Date().toISOString();
  console.error(`[obsidian-mcp-bridge ${ts}]`, ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Upstream connection state
// ---------------------------------------------------------------------------

let upstreamClient = null;
let upstreamConnected = false;
let upstreamLoopRunning = false;

function upstreamSupports(capability) {
  if (!upstreamConnected || !upstreamClient) return false;
  try {
    const caps = upstreamClient.getServerCapabilities();
    return Boolean(caps && caps[capability]);
  } catch {
    return false;
  }
}

async function notifyDownstreamToolsChanged() {
  try {
    await downstreamServer.notification({ method: 'notifications/tools/list_changed' });
    log('Отправлено notifications/tools/list_changed после переподключения к Obsidian.');
  } catch (err) {
    log('Не удалось отправить notifications/tools/list_changed:', err?.message || err);
  }
}

function handleUpstreamClosed(reason) {
  const wasConnected = upstreamConnected;
  upstreamConnected = false;
  upstreamClient = null;
  if (wasConnected) {
    log(`Соединение с Obsidian разорвано (${reason}). Буду переподключаться каждые ${RECONNECT_DELAY_MS}мс.`);
  }
}

async function connectUpstreamOnce() {
  log(`Пробую подключиться к Obsidian MCP на ${UPSTREAM_URL} ...`);
  const client = new Client(
    { name: 'obsidian-mcp-bridge-upstream-client', version: '1.0.0' },
    { capabilities: {} },
  );

  let closedAlready = false;
  const transport = new SSEClientTransport(new URL(UPSTREAM_URL));

  transport.onclose = () => {
    if (closedAlready) return;
    closedAlready = true;
    handleUpstreamClosed('транспорт закрыт');
  };
  transport.onerror = (err) => {
    log('Ошибка SSE-транспорта до/после подключения:', err?.message || err);
  };

  await client.connect(transport); // throws if Obsidian isn't reachable right now

  upstreamClient = client;
  upstreamConnected = true;
  log('Подключено к Obsidian MCP (upstream).');
  // Fire and forget - don't let a notification failure affect connection state.
  notifyDownstreamToolsChanged();
}

// Single infinite loop: try to (re)connect whenever we're not connected.
// This is intentionally the ONLY place that initiates connection attempts,
// so there is never more than one connect attempt in flight.
async function maintainUpstreamConnection() {
  if (upstreamLoopRunning) return;
  upstreamLoopRunning = true;
  while (true) {
    if (!upstreamConnected) {
      try {
        await connectUpstreamOnce();
      } catch (err) {
        log(`Не удалось подключиться к Obsidian: ${err?.message || err}. Повтор через ${RECONNECT_DELAY_MS}мс.`);
        upstreamConnected = false;
        upstreamClient = null;
      }
    }
    await sleep(RECONNECT_DELAY_MS);
  }
}

// ---------------------------------------------------------------------------
// Downstream MCP server (talks to Claude Code over stdio)
// ---------------------------------------------------------------------------

const downstreamServer = new Server(
  { name: 'obsidian-mcp-bridge', version: '1.0.0' },
  {
    capabilities: {
      // Declared statically because Claude Code reads capabilities once at
      // startup, before we know what Obsidian actually supports. Each
      // handler below checks the real upstream capabilities/connection
      // state at call time and degrades gracefully (empty list / friendly
      // error) instead of assuming anything is available.
      tools: {},
      resources: {},
      prompts: {},
    },
  },
);

// --- tools -------------------------------------------------------------

downstreamServer.setRequestHandler(ListToolsRequestSchema, async (request) => {
  if (!upstreamSupports('tools')) return { tools: [] };
  try {
    return await upstreamClient.listTools(request.params);
  } catch (err) {
    log('tools/list к Obsidian провалился:', err?.message || err);
    return { tools: [] };
  }
});

downstreamServer.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (!upstreamConnected || !upstreamClient) {
    return {
      content: [{ type: 'text', text: UNAVAILABLE_MESSAGE }],
      isError: true,
    };
  }
  try {
    return await upstreamClient.callTool(request.params);
  } catch (err) {
    log(`tools/call (${request.params?.name}) провалился:`, err?.message || err);
    return {
      content: [{ type: 'text', text: `Ошибка вызова инструмента Obsidian "${request.params?.name}": ${err?.message || err}` }],
      isError: true,
    };
  }
});

// --- resources -----------------------------------------------------------

downstreamServer.setRequestHandler(ListResourcesRequestSchema, async (request) => {
  if (!upstreamSupports('resources')) return { resources: [] };
  try {
    return await upstreamClient.listResources(request.params);
  } catch (err) {
    log('resources/list к Obsidian провалился:', err?.message || err);
    return { resources: [] };
  }
});

downstreamServer.setRequestHandler(ListResourceTemplatesRequestSchema, async (request) => {
  if (!upstreamSupports('resources')) return { resourceTemplates: [] };
  try {
    return await upstreamClient.listResourceTemplates(request.params);
  } catch (err) {
    log('resources/templates/list к Obsidian провалился:', err?.message || err);
    return { resourceTemplates: [] };
  }
});

downstreamServer.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (!upstreamConnected || !upstreamClient) {
    throw new McpError(ErrorCode.InternalError, UNAVAILABLE_MESSAGE);
  }
  try {
    return await upstreamClient.readResource(request.params);
  } catch (err) {
    log(`resources/read (${request.params?.uri}) провалился:`, err?.message || err);
    throw new McpError(ErrorCode.InternalError, `Ошибка чтения ресурса Obsidian: ${err?.message || err}`);
  }
});

// --- prompts ---------------------------------------------------------------

downstreamServer.setRequestHandler(ListPromptsRequestSchema, async (request) => {
  if (!upstreamSupports('prompts')) return { prompts: [] };
  try {
    return await upstreamClient.listPrompts(request.params);
  } catch (err) {
    log('prompts/list к Obsidian провалился:', err?.message || err);
    return { prompts: [] };
  }
});

downstreamServer.setRequestHandler(GetPromptRequestSchema, async (request) => {
  if (!upstreamConnected || !upstreamClient) {
    throw new McpError(ErrorCode.InternalError, UNAVAILABLE_MESSAGE);
  }
  try {
    return await upstreamClient.getPrompt(request.params);
  } catch (err) {
    log(`prompts/get (${request.params?.name}) провалился:`, err?.message || err);
    throw new McpError(ErrorCode.InternalError, `Ошибка получения промпта Obsidian: ${err?.message || err}`);
  }
});

// ---------------------------------------------------------------------------
// Wiring: never let anything crash this process.
// ---------------------------------------------------------------------------

process.on('uncaughtException', (err) => {
  log('uncaughtException (проигнорировано, процесс продолжает работать):', err?.stack || err);
});
process.on('unhandledRejection', (err) => {
  log('unhandledRejection (проигнорировано, процесс продолжает работать):', err?.stack || err);
});

async function main() {
  const stdioTransport = new StdioServerTransport();

  // When Claude Code closes stdin (session ended / MCP server stopped), exit
  // cleanly instead of lingering as a zombie process trying to reach Obsidian.
  stdioTransport.onclose = () => {
    log('stdio-транспорт с Claude Code закрыт, завершаю процесс.');
    process.exit(0);
  };
  stdioTransport.onerror = (err) => {
    log('Ошибка stdio-транспорта с Claude Code:', err?.message || err);
  };

  await downstreamServer.connect(stdioTransport);
  log('MCP-мост запущен. Downstream (Claude Code) готов через stdio.');

  // Start the infinite upstream reconnect loop; never await it to completion,
  // it runs for the lifetime of the process.
  maintainUpstreamConnection().catch((err) => {
    // maintainUpstreamConnection() itself never rejects (it retries forever
    // internally), but guard anyway so a bug there can't crash the process.
    log('maintainUpstreamConnection завершился неожиданно, перезапускаю:', err?.stack || err);
    upstreamLoopRunning = false;
    maintainUpstreamConnection();
  });
}

main().catch((err) => {
  log('Фатальная ошибка при старте downstream stdio-сервера:', err?.stack || err);
  process.exit(1);
});
