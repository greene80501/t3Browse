export { T3BrowseDaemon } from './daemon/server.js';
export { BrowserEngine } from './daemon/browser-engine.js';
export {
  ensureDaemonRunning,
  isDaemonCurrent,
  readDiskBuildHash,
} from './daemon/lifecycle.js';
export {
  buildScrollExpression,
  buildSnapshotExpression,
  computeSnapshotDiff,
} from './daemon/snapshot-script.js';
export {
  APP_BUILD_HASH,
  computeChromeExtensionId,
  EXTENSION_MANIFEST_KEY,
  PINNED_EXTENSION_ID,
} from './shared/config.js';
export {
  compactDisplayUrl,
  findBestMatchingTab,
  isRestrictedChromeUrl,
  normalizeNavigateUrl,
  normalizeUrlForDiff,
} from './shared/url-match.js';
export {
  discoverAgentTargets,
  patchCodexToml,
  patchJsonConfig,
  stripJsonComments,
} from './cli/installer.js';
