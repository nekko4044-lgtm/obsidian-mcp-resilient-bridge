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

// How long the FIRST tools/resources/prompts "list" request of the process
// is willing to wait for the upstream (Obsidian) connection before giving up
// and answering with an empty list. This only softens the case where
// Claude Code starts its session before Obsidian is open: Claude Code reads
// the tool list once at session start and never refreshes it later, so if we
// answer empty on that very first request, the session is stuck with no
// Obsidian tools until a full restart - even if Obsidian opens moments
// later. Kept conservative by default so it can't itself stall session
// startup worse than the problem it's mitigating; override via env if you
// want to wait longer.
const DEFAULT_STARTUP_GRACE_MS = 10000;
const STARTUP_GRACE_MS = (() => {
  const raw = process.env.OBSIDIAN_MCP_STARTUP_GRACE_MS;
  if (raw === undefined || raw === '') return DEFAULT_STARTUP_GRACE_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_STARTUP_GRACE_MS;
})();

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

// Resolvers waiting for the next successful upstream connection, used only
// by the startup-grace-period logic below. Kept separate from the reconnect
// loop itself - this is purely an observer, it never initiates or affects
// connection attempts, so it can't race with `maintainUpstreamConnection`.
let connectedWaiters = [];

function notifyConnectedWaiters() {
  const waiters = connectedWaiters;
  connectedWaiters = [];
  for (const resolve of waiters) resolve(true);
}

// Resolves true as soon as the upstream becomes connected, or false once
// `timeoutMs` elapses without that happening - whichever comes first.
function waitForUpstreamConnected(timeoutMs) {
  if (upstreamConnected) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const onConnected = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = connectedWaiters.indexOf(onConnected);
      if (idx !== -1) connectedWaiters.splice(idx, 1);
      resolve(false);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    connectedWaiters.push(onConnected);
  });
}

// Per-method "have we already handled the first call?" flags. Only the very
// first tools/list, resources/list and prompts/list request of the process
// gets the startup grace period below - every later call (and every later
// disconnect/reconnect cycle) keeps the original instant-degrade behavior.
const startupGraceHandled = { tools: false, resources: false, prompts: false };

async function awaitStartupGraceIfFirstCall(kind) {
  if (startupGraceHandled[kind]) return;
  // Mark consumed synchronously, before any await, so a second request of
  // the same kind arriving while we're still waiting never re-enters this.
  startupGraceHandled[kind] = true;
  if (upstreamConnected || STARTUP_GRACE_MS <= 0) return;
  log(
    `Первый запрос ${kind}/list от Claude Code, Obsidian ещё не подключен - жду до ${STARTUP_GRACE_MS}мс, вдруг подключится...`,
  );
  const connected = await waitForUpstreamConnected(STARTUP_GRACE_MS);
  log(
    connected
      ? `Obsidian подключился в течение grace period - отдаю реальный ${kind}/list.`
      : `Grace period (${STARTUP_GRACE_MS}мс) истёк, Obsidian так и не подключился - отдаю пустой ${kind}/list как обычно.`,
  );
}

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
  // Wake up any tools/resources/prompts "list" calls that are inside their
  // startup grace period waiting for exactly this.
  notifyConnectedWaiters();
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
  await awaitStartupGraceIfFirstCall('tools');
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
  await awaitStartupGraceIfFirstCall('resources');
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
  await awaitStartupGraceIfFirstCall('prompts');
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
