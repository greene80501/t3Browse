import vm from 'node:vm';
import type { ActStep, ChromeTabInfo, ManageToolInput, TabsToolInput, ToolResult, ViewToolInput } from '../shared/protocol.js';
import type { BrowserEngine } from './browser-engine.js';

export type TargetArg =
  | string
  | { ref?: string; selector?: string; label?: string; text?: string; role?: string; x?: number; y?: number };

interface ReadOptions {
  task: string;
  view?: TabsToolInput['view'];
  maxChars?: number;
}

export interface SandboxTabsApi {
  list(query?: string | Pick<TabsToolInput, 'task' | 'query' | 'tabId' | 'active'>): Promise<ToolResult>;
  visit(opts: { url: string; task?: string; view?: TabsToolInput['view']; maxChars?: number }): Promise<ToolResult>;
  open(opts: {
    url?: string;
    task?: string;
    color?: TabsToolInput['color'];
    focus?: boolean;
    grouping?: TabsToolInput['grouping'];
    collapsed?: boolean;
    keepOpen?: boolean;
    view?: TabsToolInput['view'];
    maxChars?: number;
  }): Promise<ToolResult>;
  use(opts: {
    url?: string;
    title?: string;
    tabId?: number;
    active?: boolean;
    openIfMissing?: boolean;
    task?: string;
    focus?: boolean;
    view?: TabsToolInput['view'];
    maxChars?: number;
  }): Promise<ToolResult>;
  read(opts: ReadOptions & { url: string }): Promise<ToolResult>;
  readMany(opts: ReadOptions & { urls: string[] }): Promise<string[]>;
  keepTask(task: string): Promise<ToolResult>;
  closeTask(task: string): Promise<ToolResult>;
  keep(tabId?: number): Promise<ToolResult>;
  close(tabId?: number): Promise<ToolResult>;
  release(tabId?: number): Promise<ToolResult>;
  finish(task?: string, keepTabIds?: number[]): Promise<ToolResult>;
  group(opts: { task: string; newTitle?: string; color?: TabsToolInput['color']; collapsed?: boolean }): Promise<ToolResult>;
}

export interface RunSandboxContext {
  tabId?: number;
  clientId?: string;
  engine: BrowserEngine;
  handleTabs: (input: TabsToolInput) => Promise<ToolResult>;
  readReference: (url: string, task: string, tabId?: number) => Promise<ChromeTabInfo>;
  getCurrentTabId: () => number | undefined;
  holdTab: (id: number) => void;
  setCurrentTabId: (id: number) => void;
  tabStateStore: Map<number, Record<string, unknown>>;
}

/**
 * Executes an agent-supplied JS snippet in a lightweight VM sandbox with a concise,
 * Playwright-inspired async `page` and `tabs` API so multi-step flows complete in 1 LLM turn.
 */
export async function executeRunScript(
  code: string,
  ctx: RunSandboxContext,
  timeoutMs = 60_000,
): Promise<ToolResult> {
  let activeTabId = ctx.tabId ?? ctx.getCurrentTabId();
  let lastImage: ToolResult['image'] | undefined;
  const logs: string[] = [];

  const requireTab = (): number => {
    if (activeTabId === undefined) {
      throw new Error(
        'No active tab selected in this run. Call `await tabs.open({ url, task })` or `await tabs.use({ url })` first.',
      );
    }
    ctx.holdTab(activeTabId);
    return activeTabId;
  };

  const getTabState = (): Record<string, unknown> => {
    const id = requireTab();
    let s = ctx.tabStateStore.get(id);
    if (!s) {
      s = {};
      ctx.tabStateStore.set(id, s);
    }
    return s;
  };

  const doStep = async (step: ActStep): Promise<string> => {
    const res = await ctx.engine.act(requireTab(), [step], 'none');
    return res.text;
  };

  function withPage<T>(operation: string, fn: (id: number) => Promise<T>): Promise<T> {
    const id = requireTab();
    return ctx.engine.withTabLock(id, () => fn(id), operation);
  }

  const page = {
    get tabId() {
      return activeTabId;
    },
    setTab(id: number) {
      activeTabId = id;
      ctx.setCurrentTabId(id);
    },
    goto: (url: string, waitUntil?: ActStep['waitUntil']) => doStep({ action: 'goto', url, waitUntil }),
    back: () => doStep({ action: 'back' }),
    forward: () => doStep({ action: 'forward' }),
    reload: () => doStep({ action: 'reload' }),
    click: (target: TargetArg) => doStep({ action: 'click', ...normalizeTarget(target) }),
    clickText: (text: string, role?: string) => doStep({ action: 'click', text, role }),
    dblclick: (target: TargetArg) => doStep({ action: 'dblclick', ...normalizeTarget(target) }),
    rightclick: (target: TargetArg) => doStep({ action: 'rightclick', ...normalizeTarget(target) }),
    hover: (target: TargetArg) => doStep({ action: 'hover', ...normalizeTarget(target) }),
    fill: (target: TargetArg, value: string, opts?: { submit?: boolean; clear?: boolean }) =>
      doStep({ action: 'fill', ...normalizeTarget(target), value, submit: opts?.submit, clear: opts?.clear }),
    fillLabel: (label: string, value: string, opts?: { submit?: boolean; clear?: boolean }) =>
      doStep({ action: 'fill', label, value, submit: opts?.submit, clear: opts?.clear }),
    type: (text: string, opts?: { target?: TargetArg; delayMs?: number; submit?: boolean; clear?: boolean }) =>
      doStep({ action: 'type', ...(opts?.target ? normalizeTarget(opts.target) : {}), text, delayMs: opts?.delayMs, submit: opts?.submit, clear: opts?.clear }),
    press: (key: string) => doStep({ action: 'press', key }),
    select: (target: TargetArg, value: string) =>
      doStep({ action: 'select', ...normalizeTarget(target), value }),
    selectLabel: (label: string, value: string) => doStep({ action: 'select', label, value }),
    check: (target: TargetArg) => doStep({ action: 'check', ...normalizeTarget(target) }),
    uncheck: (target: TargetArg) => doStep({ action: 'uncheck', ...normalizeTarget(target) }),
    scroll: (opts: { direction?: ActStep['direction']; deltaY?: number; deltaX?: number; target?: TargetArg } = { direction: 'down' }) =>
      doStep({ action: 'scroll', direction: opts.direction, deltaY: opts.deltaY, deltaX: opts.deltaX, ...(opts.target ? normalizeTarget(opts.target) : {}) }),
    wait: (
      opts:
        | number
        | {
            ms?: number;
            selector?: string;
            text?: string;
            url?: string;
            responseUrl?: string;
            status?: number;
            method?: string;
            includeBody?: boolean;
            download?: boolean | string;
            timeoutMs?: number;
          },
    ) => doStep(typeof opts === 'number' ? { action: 'wait', ms: opts } : { action: 'wait', ...opts }),
    waitForResponse: (
      urlOrOpts: string | { url: string; status?: number; method?: string; includeBody?: boolean; timeoutMs?: number },
    ) =>
      doStep(
        typeof urlOrOpts === 'string'
          ? { action: 'wait', responseUrl: urlOrOpts }
          : {
              action: 'wait',
              responseUrl: urlOrOpts.url,
              status: urlOrOpts.status,
              method: urlOrOpts.method,
              includeBody: urlOrOpts.includeBody,
              timeoutMs: urlOrOpts.timeoutMs,
            },
      ),
    waitForDownload: (opts?: string | { filter?: string; timeoutMs?: number }) =>
      doStep(
        typeof opts === 'string'
          ? { action: 'wait', download: opts }
          : { action: 'wait', download: opts?.filter ?? true, timeoutMs: opts?.timeoutMs },
      ),
    upload: (target: TargetArg, files: string[]) =>
      doStep({ action: 'upload', ...normalizeTarget(target), files }),
    dialog: (accept = true, promptText?: string) => doStep({ action: 'dialog', accept, promptText }),
    eval: async <T = unknown>(expression: string, mainWorld = false): Promise<T> =>
      withPage('eval', (id) => ctx.engine.evalInTab<T>(id, expression, { mainWorld })),
    outline: async () => (await ctx.engine.view(requireTab(), { mode: 'outline' })).text,
    snapshot: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'snapshot' })).text,
    diff: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'diff' })).text,
    text: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'text' })).text,
    readPageText: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'text' })).text,
    markdown: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'markdown' })).text,
    readMarkdown: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'markdown' })).text,
    html: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'html' })).text,
    readSectionHtml: async (section: string, opts?: Omit<ViewToolInput, 'mode' | 'tabId' | 'section'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, section, mode: 'html' })).text,
    readSection: async (
      section: string,
      mode: 'text' | 'markdown' | 'html' | 'snapshot' | 'tables' | 'links' = 'text',
      opts?: Omit<ViewToolInput, 'mode' | 'tabId' | 'section'>,
    ) => (await ctx.engine.view(requireTab(), { ...opts, section, mode })).text,
    tables: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'tables' })).text,
    readTables: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'tables' })).text,
    links: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'links' })).text,
    readLinks: async (find?: string, opts?: Omit<ViewToolInput, 'mode' | 'tabId' | 'find'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, find, mode: 'links' })).text,
    find: async (query: string, opts?: Omit<ViewToolInput, 'mode' | 'tabId' | 'find'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, find: query, mode: 'find' })).text,
    extract: async <T = unknown>(
      schema: Record<string, unknown>,
      opts?: Omit<ViewToolInput, 'mode' | 'tabId' | 'schema'>,
    ): Promise<T> => (await ctx.engine.view(requireTab(), { ...opts, schema, mode: 'extract' })).data as T,
    screenshot: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) => {
      const res = await ctx.engine.view(requireTab(), { ...opts, mode: 'screenshot' });
      if (res.image) lastImage = res.image;
      return res.text;
    },
    pdf: async (opts?: { savePath?: string }) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'pdf' })).text,
    console: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'console' })).text,
    network: async (opts?: Omit<ViewToolInput, 'mode' | 'tabId'>) =>
      (await ctx.engine.view(requireTab(), { ...opts, mode: 'network' })).text,
    downloads: async (opts?: { filter?: string; limit?: number }) =>
      (await ctx.engine.viewDownloads(opts)).text,
    storage: async (opts?: {
      op?: 'read' | 'set' | 'clear';
      type?: 'all' | 'localStorage' | 'sessionStorage' | 'cookies';
      filter?: string;
      key?: string;
      value?: string;
    }) =>
      (
        await ctx.engine.manageTab(requireTab(), {
          action: 'storage',
          storageOp: opts?.op,
          storageType: opts?.type,
          filter: opts?.filter,
          key: opts?.key,
          value: opts?.value,
        })
      ).text,
    route: async (opts: {
      urlPattern: string;
      block?: boolean;
      status?: number;
      body?: string;
      contentType?: string;
      headers?: Record<string, string>;
    }) =>
      (
        await ctx.engine.manageTab(requireTab(), {
          action: 'route',
          routeOp: 'add',
          ...opts,
        })
      ).text,
    unroute: async (urlPattern?: string) =>
      (
        await ctx.engine.manageTab(requireTab(), {
          action: 'route',
          routeOp: 'clear',
          urlPattern,
        })
      ).text,
    resize: async (width: number, height: number, opts?: { mobile?: boolean; windowResize?: boolean }) =>
      (await ctx.engine.manageTab(requireTab(), { action: 'resize', width, height, ...opts })).text,
    emulate: async (opts: Omit<ManageToolInput, 'action' | 'tabId'>) =>
      (await ctx.engine.manageTab(requireTab(), { action: 'emulate', ...opts })).text,
    resetEmulation: async () =>
      (await ctx.engine.manageTab(requireTab(), { action: 'reset_emulation' })).text,
    captureStart: async (opts?: { console?: boolean; network?: boolean }) =>
      (await ctx.engine.manageTab(requireTab(), { action: 'capture_start', ...opts })).text,
    captureStop: async (opts?: { console?: boolean; network?: boolean }) =>
      (await ctx.engine.manageTab(requireTab(), { action: 'capture_stop', ...opts })).text,
    url: () => withPage('url', (id) => ctx.engine.getTabUrl(id)),
    title: () => withPage('title', (id) => ctx.engine.getTabTitle(id)),
    get state() {
      return getTabState();
    },
  };

  const cleanup = async (input: TabsToolInput) => {
    const result = await ctx.handleTabs({ ...input, clientId: ctx.clientId });
    const ids = result.data as Record<string, number[]> | undefined;
    const id = activeTabId;
    if (id !== undefined && ['closed', 'detached', 'released', 'closedOwned', 'detachedBorrowed', 'missing']
      .some(key => ids?.[key]?.includes(id))) {
      activeTabId = undefined;
    }
    return result;
  };

  async function readReferences(urls: string[], opts: ReadOptions): Promise<ToolResult[]> {
    if (!Array.isArray(urls) || !urls.length || !opts.task?.trim()) throw Error('Provide a task and at least one URL');
    const targets = Array.from(urls, url => {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || !URL.canParse(url)) {
        throw Error('Reference reads require HTTP or HTTPS URLs');
      }
      return url;
    });
    const results: ToolResult[] = [];
    let id: number | undefined;
    try {
      for (const url of targets) {
        const tab = await ctx.readReference(url, opts.task, id);
        id = tab.tabId;
        ctx.holdTab(id);
        const title = tab.title || '(untitled)';
        if (opts.view === 'title') {
          results.push({ text: title, tabId: id });
          continue;
        }
        const mode = opts.view === 'interactive' ? 'snapshot' : opts.view === 'none' ? 'outline' : opts.view;
        const result = await ctx.engine.view(id, {
          mode: mode ?? 'outline', maxChars: opts.maxChars, interactiveOnly: opts.view === 'interactive',
        });
        results.push(mode === 'links' ? { ...result, text: title + '\n' + result.text } : result);
      }
      return results;
    } finally {
      if (id !== undefined) {
        const done = await ctx.handleTabs({ action: 'finish', task: opts.task, tabId: id, clientId: ctx.clientId });
        const state = done.data as { failed?: number[]; kept?: number[] };
        if (state?.failed?.length) throw Error(done.text);
        if (state?.kept?.length) logs.push(done.text);
      }
    }
  }

  const tabs: SandboxTabsApi = {
    list: (filter) => ctx.handleTabs({
      ...(typeof filter === 'string' ? { query: filter } : filter),
      action: 'list', clientId: ctx.clientId,
    }),
    visit: async (opts) => {
      const res = await ctx.handleTabs({ ...opts, action: 'visit', clientId: ctx.clientId });
      if (res.tabId !== undefined) {
        activeTabId = res.tabId;
        ctx.setCurrentTabId(res.tabId);
      }
      return res;
    },
    open: async (opts) => {
      const res = await ctx.handleTabs({ action: 'open', ...opts, clientId: ctx.clientId });
      if (res.tabId !== undefined) {
        activeTabId = res.tabId;
        ctx.setCurrentTabId(res.tabId);
      }
      return res;
    },
    use: async (opts) => {
      const res = await ctx.handleTabs({ action: 'use', ...opts, clientId: ctx.clientId });
      if (res.tabId !== undefined) {
        activeTabId = res.tabId;
        ctx.setCurrentTabId(res.tabId);
      }
      return res;
    },
    read: async (opts) => (await readReferences([opts.url], opts))[0]!,
    readMany: async (opts) => (await readReferences(opts.urls, opts)).map(result => result.text),
    keepTask: (task) => ctx.handleTabs({ action: 'keep', task, clientId: ctx.clientId }),
    closeTask: (task) => cleanup({ action: 'close', task }),
    keep: (tabId) => ctx.handleTabs({ action: 'keep', tabId: tabId ?? activeTabId, clientId: ctx.clientId }),
    close: (tabId) => cleanup({ action: 'close', tabId: tabId ?? activeTabId }),
    release: (tabId) => cleanup({ action: 'release', tabId: tabId ?? activeTabId }),
    finish: (task, keepTabIds) => cleanup({ action: 'finish', task, keepTabIds }),
    group: (opts) => ctx.handleTabs({ action: 'group', ...opts, clientId: ctx.clientId }),
  };

  const sandbox = vm.createContext({
    page,
    tabs,
    sleep: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 30_000))),
    console: {
      log: (...args: unknown[]) => logs.push(args.map(formatVal).join(' ')),
      warn: (...args: unknown[]) => logs.push('[warn] ' + args.map(formatVal).join(' ')),
      error: (...args: unknown[]) => logs.push('[error] ' + args.map(formatVal).join(' ')),
    },
    URL,
    URLSearchParams,
    JSON,
    Math,
    Date,
    RegExp,
    Array,
    Object,
    Map,
    Set,
    Promise,
    Error,
  });

  const wrapped = `(async () => {\n${code}\n})()`;
  const script = new vm.Script(wrapped, { filename: 't3browse-run.js' });
  const promise = script.runInContext(sandbox, { timeout: Math.min(timeoutMs, 10_000) }) as Promise<unknown>;

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let result: unknown;
  try {
    result = await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => reject(new Error(`Script timed out after ${timeoutMs}ms`)), timeoutMs);
        timeoutTimer.unref();
      }),
    ]);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }

  const parts: string[] = [];
  if (activeTabId !== undefined) parts.push(`[tab #${activeTabId}]`);
  if (logs.length > 0) parts.push(logs.join('\n'));
  if (result !== undefined) parts.push(formatVal(result));
  if (result === undefined && !logs.length && !lastImage) parts.push('(completed)');

  const text = parts.join('\n');
  return {
    text: text.length > 20_000 ? text.slice(0, 20_000) + '\n…[truncated]' : text,
    tabId: activeTabId,
    image: lastImage,
  };
}

function normalizeTarget(
  target: TargetArg,
): { ref?: string; selector?: string; label?: string; text?: string; role?: string; x?: number; y?: number } {
  if (typeof target === 'string') {
    if (/^e\d+$/.test(target.trim())) return { ref: target.trim() };
    return { selector: target };
  }
  return target;
}

function formatVal(v: unknown): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
