export type TabOwnership = 'user' | 'owned' | 'borrowed';

export type ChromeGroupColor =
  | 'grey'
  | 'blue'
  | 'red'
  | 'yellow'
  | 'green'
  | 'pink'
  | 'purple'
  | 'cyan'
  | 'orange';

export interface ChromeTabInfo {
  tabId: number;
  windowId: number;
  index: number;
  url: string;
  title: string;
  active: boolean;
  pinned: boolean;
  status?: string;
  auditing?: boolean;
  groupId: number;
  groupTitle?: string;
  groupColor?: ChromeGroupColor;
  groupCollapsed?: boolean;
  ownership: TabOwnership;
  reading?: boolean;
  clientId?: string;
  task?: string;
  keepOpen?: boolean;
  attached: boolean;
  protected?: boolean;
  lastUsedAt?: number;
}

export interface TaskGroupSummary {
  clientId?: string;
  task: string;
  groupId?: number;
  color?: ChromeGroupColor;
  tabIds: number[];
  keptIds?: number[];
  collapsed?: boolean;
}

export interface LastActionInfo {
  label: string;
  ms?: number;
  ts: number;
}

export interface ExtensionStatus {
  connected: boolean;
  extensionId?: string;
  extensionVersion?: string;
  userAgent?: string;
  paused?: boolean;
  protectedDomains?: string[];
  lastAction?: LastActionInfo | null;
  actionLog?: LastActionInfo[];
  attachedTabIds: number[];
  ownedTabIds: number[];
  borrowedTabIds: number[];
  taskGroups: TaskGroupSummary[];
}

export interface SafetyStateResponse {
  ok: boolean;
  paused: boolean;
  protectedDomains: string[];
  domain?: string;
  added?: string[];
  removed?: string;
  lastAction?: LastActionInfo | null;
  actionLog?: LastActionInfo[];
}

// ── Extension <-> Daemon WebSocket Wire Protocol ───────────────────────────

export interface DownloadInfo {
  id: number;
  url: string;
  finalUrl?: string;
  filename: string;
  mime?: string;
  state: 'in_progress' | 'complete' | 'interrupted' | string;
  bytesReceived?: number;
  totalBytes?: number;
  startTime?: string;
  endTime?: string;
  error?: string;
}

export type ExtMethod =
  | 'tabs.list'
  | 'tabs.visit'
  | 'tabs.open'
  | 'tabs.attachUser'
  | 'tabs.keep'
  | 'tabs.close'
  | 'tabs.release'
  | 'tabs.finishTask'
  | 'tabs.focus'
  | 'tabs.groupUpdate'
  | 'tabs.navigate'
  | 'tabs.goBack'
  | 'tabs.goForward'
  | 'tabs.reload'
  | 'tabs.captureVisible'
  | 'scripting.op'
  | 'scripting.listFrames'
  | 'downloads.list'
  | 'debugger.authorize'
  | 'debugger.attach'
  | 'debugger.detach'
  | 'debugger.send'
  | 'window.resize'
  | 'safety.get'
  | 'safety.setPaused'
  | 'safety.addProtected'
  | 'safety.removeProtected'
  | 'safety.applyPresets'
  | 'status';

export interface DaemonToExtRequest {
  type: 'request';
  id: string;
  method: ExtMethod;
  params?: Record<string, unknown>;
}

export interface DaemonToExtHelloAck {
  type: 'hello_ack';
  daemonVersion: string;
  port: number;
}

export interface WirePing {
  type: 'ping';
  ts: number;
}

export interface WirePong {
  type: 'pong';
  ts: number;
}

export interface DaemonToExtActivity {
  type: 'activity';
  label: string;
  ms?: number;
  ts: number;
}

export type DaemonToExtMessage =
  | DaemonToExtRequest
  | DaemonToExtHelloAck
  | DaemonToExtActivity
  | WirePing
  | WirePong;

export interface ExtToDaemonHello {
  type: 'hello';
  token: string;
  extensionId: string;
  version: string;
  userAgent?: string;
  capabilities?: {
    scopedTabs?: boolean;
    debuggerConsent?: boolean;
    scriptingOps?: boolean;
    scriptingFrames?: boolean;
  };
}

export interface ExtToDaemonResponse {
  type: 'response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
}

export interface ExtToDaemonEvent {
  type: 'event';
  event:
    | 'cdp'
    | 'tab.removed'
    | 'tab.updated'
    | 'tab.detached'
    | 'group.removed'
    | 'tab.adopted'
    | 'download.created'
    | 'download.changed';
  payload: Record<string, unknown>;
}

export type ExtToDaemonMessage =
  | ExtToDaemonHello
  | ExtToDaemonResponse
  | ExtToDaemonEvent
  | WirePing
  | WirePong;

// ── Tool API Contracts (MCP / CLI -> Daemon HTTP) ──────────────────────────

export interface TabsToolInput {
  action: 'list' | 'visit' | 'open' | 'use' | 'keep' | 'close' | 'release' | 'finish' | 'group';
  url?: string;
  title?: string;
  query?: string;
  tabId?: number;
  active?: boolean;
  task?: string;
  newTitle?: string;
  color?: ChromeGroupColor;
  focus?: boolean;
  grouping?: 'auto' | 'always' | 'never';
  collapsed?: boolean;
  keepOpen?: boolean;
  keepTabIds?: number[];
  openIfMissing?: boolean;
  view?: 'none' | 'snapshot' | 'interactive' | 'outline' | 'text' | 'markdown' | 'links' | 'title';
  maxChars?: number;
  clientId?: string;
}

export interface ViewToolInput {
  tabId?: number;
  mode?:
    | 'snapshot'
    | 'diff'
    | 'outline'
    | 'text'
    | 'markdown'
    | 'html'
    | 'tables'
    | 'links'
    | 'find'
    | 'extract'
    | 'screenshot'
    | 'console'
    | 'network'
    | 'downloads'
    | 'pdf';
  selector?: string;
  section?: string;
  find?: string;
  ref?: string;
  scope?: 'auto' | 'main' | 'full';
  interactiveOnly?: boolean;
  rawHtml?: boolean;
  offset?: number;
  maxChars?: number;
  schema?: Record<string, unknown>;
  annotate?: boolean;
  fullPage?: boolean;
  format?: 'jpeg' | 'png' | 'webp';
  quality?: number;
  maxDim?: number;
  savePath?: string;
  filter?: string;
  level?: 'all' | 'error' | 'warn' | 'info' | 'log';
  limit?: number;
  clear?: boolean;
  includeBodies?: boolean;
  clientId?: string;
}

export type ActionType =
  | 'goto'
  | 'back'
  | 'forward'
  | 'reload'
  | 'click'
  | 'dblclick'
  | 'rightclick'
  | 'hover'
  | 'fill'
  | 'type'
  | 'press'
  | 'select'
  | 'check'
  | 'uncheck'
  | 'drag'
  | 'scroll'
  | 'wait'
  | 'upload'
  | 'dialog'
  | 'eval';

export interface ActStep {
  action: ActionType;
  ref?: string;
  selector?: string;
  label?: string;
  role?: string;
  x?: number;
  y?: number;
  toRef?: string;
  toSelector?: string;
  toX?: number;
  toY?: number;
  url?: string;
  value?: string;
  text?: string;
  key?: string;
  files?: string[];
  accept?: boolean;
  promptText?: string;
  code?: string;
  mainWorld?: boolean;
  delayMs?: number;
  submit?: boolean;
  clear?: boolean;
  deltaX?: number;
  deltaY?: number;
  direction?: 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom';
  ms?: number;
  timeoutMs?: number;
  waitUntil?: 'domcontentloaded' | 'load' | 'networkidle';
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
  trusted?: boolean;
  responseUrl?: string;
  status?: number;
  method?: string;
  includeBody?: boolean;
  download?: boolean | string;
}

export interface ActToolInput extends Partial<ActStep> {
  tabId?: number;
  steps?: ActStep[];
  returnView?: 'none' | 'diff' | 'snapshot' | 'text' | 'screenshot';
  clientId?: string;
}

export interface RunToolInput {
  tabId?: number;
  code: string;
  timeoutMs?: number;
  clientId?: string;
}

export interface ManageToolInput {
  action: 'resize' | 'emulate' | 'reset_emulation' | 'capture_start' | 'capture_stop' | 'storage' | 'route' | 'status';
  tabId?: number;
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  mobile?: boolean;
  colorScheme?: 'dark' | 'light' | 'no-preference';
  userAgent?: string;
  latitude?: number;
  longitude?: number;
  accuracy?: number;
  timezone?: string;
  windowResize?: boolean;
  console?: boolean;
  network?: boolean;
  storageOp?: 'read' | 'set' | 'clear';
  storageType?: 'all' | 'localStorage' | 'sessionStorage' | 'cookies';
  filter?: string;
  key?: string;
  value?: string;
  routeOp?: 'add' | 'list' | 'clear';
  urlPattern?: string;
  block?: boolean;
  status?: number;
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
  clientId?: string;
}

export interface ToolResult {
  text: string;
  tabId?: number;
  data?: unknown;
  image?: {
    mimeType: string;
    base64: string;
  };
}
