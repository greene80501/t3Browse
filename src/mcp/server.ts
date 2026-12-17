import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  callDaemonTool,
  findRunningDaemon,
  notifyClientDisconnect,
} from '../daemon/lifecycle.js';
import { APP_NAME, APP_VERSION } from '../shared/config.js';
import type { ToolResult } from '../shared/protocol.js';

export type McpToolsMode = 'standard' | 'ultra' | 'granular';

function buildInstructions(toolsMode: McpToolsMode): string {
  if (toolsMode === 'ultra') {
    return [
      't3Browse drives the user’s real Chrome (logins & tabs).',
      'New tabs: `tabs({action:"open",url,task,view:"outline"|"snapshot"})`; `tabs({action:"finish",task})` when done.',
      'User tabs: `tabs({action:"use",url|active:true,view})` stays in place (never regroups/closes).',
      'Use `run` with `page` (outline,readPageText,readMarkdown,readSectionHtml,readTables,readLinks,find,snapshot,diff,click,clickText,fill,fillLabel,select,scroll,wait,screenshot,pdf,console,network,eval,resize,emulate) & `tabs`.',
    ].join('\n');
  }
  if (toolsMode === 'granular') {
    return [
      't3Browse drives the user’s real Chrome (logins & tabs).',
      'New tabs: `tabs({action:"open",url,task,view:"outline"})`; `tabs({action:"finish",task})` when done.',
      'User tabs: `tabs({action:"use",url|active:true,view:"outline"})` stays in place (never regroups/closes).',
      'Read progressively: `read_page_outline` -> `read_page_text`/`read_page_markdown`/`read_section_html`/`read_tables`/`read_links`/`find_in_page` on chosen `section`.',
    ].join('\n');
  }
  return [
    't3Browse drives the user’s real Chrome (logins & tabs).',
    'New tabs: `tabs({action:"open",url,task,view:"outline"|"snapshot"})`; `tabs({action:"finish",task})` when done.',
    'User tabs: `tabs({action:"use",url|active:true,view})` stays in place (never regroups/closes).',
    'Read progressively: `view({mode:"outline"})` -> `view({mode:"text"|"markdown"|"html"|"tables"|"links"|"snapshot",section:"s1"})` or `mode:"find"`. Batch `act` (supports `ref`/`selector`/`text`/`label`) or use `run`.',
  ].join('\n');
}

function toMcpContent(res: ToolResult) {
  const content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  > = [];
  if (res.text) {
    content.push({ type: 'text', text: res.text });
  }
  if (res.image) {
    content.push({
      type: 'image',
      data: res.image.base64,
      mimeType: res.image.mimeType,
    });
  }
  return { content };
}

const actStepSchema = z.object({
  action: z.enum([
    'goto', 'back', 'forward', 'reload',
    'click', 'dblclick', 'rightclick', 'hover',
    'fill', 'type', 'press', 'select', 'check', 'uncheck',
    'drag', 'scroll', 'wait', 'upload', 'dialog', 'eval',
  ]),
  ref: z.string().optional(),
  selector: z.string().optional(),
  label: z.string().optional(),
  role: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  toRef: z.string().optional(),
  toSelector: z.string().optional(),
  toX: z.number().optional(),
  toY: z.number().optional(),
  url: z.string().optional(),
  value: z.string().optional(),
  text: z.string().optional(),
  key: z.string().optional(),
  files: z.array(z.string()).optional(),
  accept: z.boolean().optional(),
  promptText: z.string().optional(),
  code: z.string().optional(),
  mainWorld: z.boolean().optional(),
  delayMs: z.number().optional(),
  submit: z.boolean().optional(),
  clear: z.boolean().optional(),
  deltaX: z.number().optional(),
  deltaY: z.number().optional(),
  direction: z.enum(['up', 'down', 'left', 'right', 'top', 'bottom']).optional(),
  ms: z.number().optional(),
  timeoutMs: z.number().optional(),
  waitUntil: z.enum(['domcontentloaded', 'load', 'networkidle']).optional(),
  modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional(),
  trusted: z.boolean().optional(),
  responseUrl: z.string().optional(),
  status: z.number().int().optional(),
  method: z.string().optional(),
  includeBody: z.boolean().optional(),
  download: z.union([z.boolean(), z.string()]).optional(),
});

export async function startMcpServer(
  binEntryPath: string,
  toolsMode: McpToolsMode = 'standard',
): Promise<void> {
  const clientId = `mcp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  let cleanedUp = false;

  const server = new McpServer(
    { name: APP_NAME, version: APP_VERSION },
    { instructions: buildInstructions(toolsMode) },
  );

  // 1. tabs (present in all modes)
  server.tool(
    'tabs',
    'Tabs & groups: list, open (task group), use (existing tab in place), group, close, release, finish. Optional `view` reads in 1 turn.',
    {
      action: z.enum(['list', 'open', 'use', 'close', 'release', 'finish', 'group']),
      url: z.string().optional(),
      title: z.string().optional(),
      query: z.string().optional(),
      tabId: z.number().int().optional(),
      active: z.boolean().optional(),
      task: z.string().optional(),
      newTitle: z.string().optional(),
      color: z.enum(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']).optional(),
      focus: z.boolean().optional(),
      collapsed: z.boolean().optional(),
      keepOpen: z.boolean().optional(),
      openIfMissing: z.boolean().optional(),
      forceCloseUserTab: z.boolean().optional(),
      view: z.enum(['none', 'snapshot', 'interactive', 'outline', 'text', 'markdown']).optional(),
      maxChars: z.number().int().optional(),
    },
    async (args) => {
      const res = await callDaemonTool(binEntryPath, 'tabs', { ...args, clientId });
      return toMcpContent(res);
    },
  );

  // 2. run (present in all modes; in `ultra` mode it is the primary execution & reading surface)
  server.tool(
    'run',
    toolsMode === 'ultra'
      ? 'Async JS with `page` (outline,readPageText,readMarkdown,readSectionHtml,readSection,readTables,readLinks,find,extract,snapshot,diff,goto,click,clickText,fill,fillLabel,select,press,scroll,wait,screenshot,pdf,console,network,downloads,storage,route,unroute,eval,resize,emulate) & `tabs`.'
      : 'Async JS with `page` (outline,readPageText,readMarkdown,readSectionHtml,readTables,readLinks,find,extract,snapshot,diff,clickText,fillLabel,storage,route,unroute,eval,resize) & `tabs` in 1 turn.',
    {
      tabId: z.number().int().optional(),
      code: z.string(),
      timeoutMs: z.number().int().optional(),
    },
    async (args) => {
      const res = await callDaemonTool(binEntryPath, 'run', { ...args, clientId });
      return toMcpContent(res);
    },
  );

  if (toolsMode !== 'ultra') {
    // 3. view (progressive disclosure + inspection)
    server.tool(
      'view',
      toolsMode === 'granular'
        ? 'Interactive `snapshot`/`diff`, `screenshot` (annotate:true for [eN] tags), `console`, `network` (JSON digest), `downloads`, or `pdf`.'
        : 'Read/inspect: outline (s1,s2…), text/markdown/html (paginated via offset), tables, links, find, extract (schema:{field:"css[@attr]"}), snapshot, diff, screenshot (annotate:true), console, network (JSON digest), downloads, pdf.',
      {
        tabId: z.number().int().optional(),
        mode:
          toolsMode === 'granular'
            ? z.enum(['snapshot', 'diff', 'screenshot', 'console', 'network', 'downloads', 'pdf']).optional()
            : z
                .enum([
                  'snapshot', 'diff', 'outline', 'text', 'markdown', 'html',
                  'tables', 'links', 'find', 'extract', 'screenshot', 'console', 'network', 'downloads', 'pdf',
                ])
                .optional(),
        section: z.string().optional(),
        selector: z.string().optional(),
        find: z.string().optional(),
        ref: z.string().optional(),
        scope: z.enum(['auto', 'main', 'full']).optional(),
        interactiveOnly: z.boolean().optional(),
        rawHtml: z.boolean().optional(),
        offset: z.number().int().nonnegative().optional(),
        maxChars: z.number().int().optional(),
        schema: z.record(z.unknown()).optional().describe('CSS map {field:"css[@attr]"} or {rows:{selector,fields}} (not JSON Schema)'),
        annotate: z.boolean().optional(),
        fullPage: z.boolean().optional(),
        format: z.enum(['jpeg', 'png', 'webp']).optional(),
        quality: z.number().int().optional(),
        maxDim: z.number().int().optional(),
        savePath: z.string().optional(),
        filter: z.string().optional(),
        level: z.enum(['all', 'error', 'warn', 'info', 'log']).optional(),
        limit: z.number().int().optional(),
        clear: z.boolean().optional(),
        includeBodies: z.boolean().optional(),
      },
      async (args) => {
        const res = await callDaemonTool(binEntryPath, 'view', { ...args, clientId });
        return toMcpContent(res);
      },
    );

    // 4. act
    server.tool(
      'act',
      'Run 1+ steps (`ref|selector|label|text|role|x/y`). Auto-returns compact `diff`.',
      {
        tabId: z.number().int().optional(),
        steps: z.array(actStepSchema).min(1),
        returnView: z.enum(['none', 'diff', 'snapshot', 'text', 'screenshot']).optional(),
      },
      async (args) => {
        const res = await callDaemonTool(binEntryPath, 'act', { ...args, clientId });
        return toMcpContent(res);
      },
    );

    // 5. manage
    server.tool(
      'manage',
      'Resize/emulate (mobile,dark,UA,geo,tz), toggle console/network capture, inspect/set/clear redacted `storage`, mock/block requests via `route`, or `status`.',
      {
        action: z.enum(['resize', 'emulate', 'reset_emulation', 'capture_start', 'capture_stop', 'storage', 'route', 'status']),
        tabId: z.number().int().optional(),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
        deviceScaleFactor: z.number().optional(),
        mobile: z.boolean().optional(),
        colorScheme: z.enum(['dark', 'light', 'no-preference']).optional(),
        userAgent: z.string().optional(),
        latitude: z.number().optional(),
        longitude: z.number().optional(),
        accuracy: z.number().optional(),
        timezone: z.string().optional(),
        windowResize: z.boolean().optional(),
        console: z.boolean().optional(),
        network: z.boolean().optional(),
        storageOp: z.enum(['read', 'set', 'clear']).optional(),
        storageType: z.enum(['all', 'localStorage', 'sessionStorage', 'cookies']).optional(),
        filter: z.string().optional(),
        key: z.string().optional(),
        value: z.string().optional(),
        routeOp: z.enum(['add', 'list', 'clear']).optional(),
        urlPattern: z.string().optional(),
        block: z.boolean().optional(),
        status: z.number().int().optional(),
        body: z.string().optional(),
        contentType: z.string().optional(),
        headers: z.record(z.string()).optional(),
      },
      async (args) => {
        const res = await callDaemonTool(binEntryPath, 'manage', { ...args, clientId });
        return toMcpContent(res);
      },
    );
  }

  if (toolsMode === 'granular') {
    // Dedicated progressive-disclosure reader tools (opt-in via `--tools granular`)
    server.tool(
      'read_page_outline',
      'Return compact page outline with section IDs (`s1`, `s2`…), word/control counts, tables/forms counts, and meta summary.',
      { tabId: z.number().int().optional() },
      async (args) => toMcpContent(await callDaemonTool(binEntryPath, 'view', { ...args, mode: 'outline', clientId })),
    );

    server.tool(
      'read_page_text',
      'Extract clean readable text from `<main>` or a chosen `section`/`selector` (strips nav/footer/aside/select clutter). Supports `offset` pagination & `find` filter.',
      {
        tabId: z.number().int().optional(),
        section: z.string().optional(),
        selector: z.string().optional(),
        find: z.string().optional(),
        offset: z.number().int().nonnegative().optional(),
        maxChars: z.number().int().optional(),
      },
      async (args) => toMcpContent(await callDaemonTool(binEntryPath, 'view', { ...args, mode: 'text', clientId })),
    );

    server.tool(
      'read_page_markdown',
      'Convert `<main>` or a chosen `section`/`selector` into clean Markdown (headings, lists, code, links, tables). Supports `offset` pagination.',
      {
        tabId: z.number().int().optional(),
        section: z.string().optional(),
        selector: z.string().optional(),
        offset: z.number().int().nonnegative().optional(),
        maxChars: z.number().int().optional(),
      },
      async (args) => toMcpContent(await callDaemonTool(binEntryPath, 'view', { ...args, mode: 'markdown', clientId })),
    );

    server.tool(
      'read_section_html',
      'Extract stripped semantic HTML (classes/styles/SVGs removed) for a chosen `section` or `selector`. Pass `rawHtml:true` for untouched DOM; supports `offset`.',
      {
        tabId: z.number().int().optional(),
        section: z.string().optional(),
        selector: z.string().optional(),
        rawHtml: z.boolean().optional(),
        offset: z.number().int().nonnegative().optional(),
        maxChars: z.number().int().optional(),
      },
      async (args) => toMcpContent(await callDaemonTool(binEntryPath, 'view', { ...args, mode: 'html', clientId })),
    );

    server.tool(
      'extract_structured',
      'Extract structured JSON directly from the DOM using a CSS selector map `schema` (e.g. `{title:"h1",rows:{selector:"tbody tr",fields:{name:"td:nth-child(1)"}}}`).',
      {
        tabId: z.number().int().optional(),
        schema: z.record(z.unknown()).describe('CSS map {field:"css[@attr]"} or {rows:{selector,fields}} (not JSON Schema)'),
        section: z.string().optional(),
        selector: z.string().optional(),
        limit: z.number().int().optional(),
        maxChars: z.number().int().optional(),
      },
      async (args) => toMcpContent(await callDaemonTool(binEntryPath, 'view', { ...args, mode: 'extract', clientId })),
    );

    server.tool(
      'read_tables',
      'Extract visible HTML tables / ARIA grids as clean Markdown tables.',
      {
        tabId: z.number().int().optional(),
        section: z.string().optional(),
        selector: z.string().optional(),
        limit: z.number().int().optional(),
        maxChars: z.number().int().optional(),
      },
      async (args) => toMcpContent(await callDaemonTool(binEntryPath, 'view', { ...args, mode: 'tables', clientId })),
    );

    server.tool(
      'read_links',
      'Extract deduplicated visible page links as `[label](clean-url)`, optionally filtered by `find`.',
      {
        tabId: z.number().int().optional(),
        section: z.string().optional(),
        selector: z.string().optional(),
        find: z.string().optional(),
        limit: z.number().int().optional(),
      },
      async (args) => toMcpContent(await callDaemonTool(binEntryPath, 'view', { ...args, mode: 'links', clientId })),
    );

    server.tool(
      'find_in_page',
      'DOM grep: return only lines & clickable `[eN]` refs matching `find` across the page or `section`.',
      {
        tabId: z.number().int().optional(),
        find: z.string(),
        section: z.string().optional(),
        selector: z.string().optional(),
        interactiveOnly: z.boolean().optional(),
        maxChars: z.number().int().optional(),
      },
      async (args) => toMcpContent(await callDaemonTool(binEntryPath, 'view', { ...args, mode: 'find', clientId })),
    );
  }

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    const daemon = await findRunningDaemon().catch(() => undefined);
    if (daemon) {
      await notifyClientDisconnect(daemon.port, clientId);
    }
  };

  process.stdin.on('end', () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    void cleanup().finally(() => process.exit(0));
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
