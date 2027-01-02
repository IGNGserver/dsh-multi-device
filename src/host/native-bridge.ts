/**
 * Device-page bridge: the tiny script the local reverse proxy injects into the
 * framed remote DSH page, plus the HTML injection helper.
 *
 * Why a bridge at all: DSH Web has no URL router, and the remote page's own
 * client state (selected Session, unread set, title, workspace fold state) is
 * only reachable from inside that page. The script runs before the DSH client
 * modules materialize, wraps the module table, and captures the client Context
 * that owns `uiWorkspace` so the Host can mirror what the page is showing.
 *
 * The bridge talks to the proxy over a same-origin WebSocket
 * (`/__md/bridge`), not `postMessage`: the proxy is the one local origin that
 * already carries the HttpOnly proxy cookie, and Electron `<webview>` guests
 * do not expose a reliable `contentWindow`.
 *
 * Failure is always explicit: unsupported workspace/session contracts report a
 * bridge failure or navigation error; the native page is never replaced by a
 * mirror renderer.
 *
 * @module dsh-multi-device/host/native-bridge
 */
import type { NativePageCapabilities, NativePageRelease, WorkspaceViewState } from '../contract.ts'
import { sanitizeWorkspaceViewState } from '../contract.ts'


/** Path the proxy serves the bridge script from (root-relative inside the frame). */
export const NATIVE_BRIDGE_SCRIPT_PATH = '/__md/bridge.js'

/** Same-origin WebSocket the bridge opens to receive commands. */
export const NATIVE_BRIDGE_SOCKET_PATH = '/__md/bridge'

/** The DSH client module that owns `uiWorkspace` in 0.2.x. */
export const NATIVE_BRIDGE_WORKSPACE_MODULE = '@deepseek-ai/dsh-client-ui-workspace'

/** Bounded client-plugin count kept from one page's boot graph. */
const MAX_PAGE_CLIENT_PLUGINS = 400
/** Bound for a release identifier / client plugin id in a page report. */
const MAX_PAGE_CAPABILITY_TEXT = 160

/**
 * Plain-JS bridge source. Kept as a template string (not a bundled module) so
 * the proxy can serve it byte-for-byte without another build target.
 */
export const NATIVE_BRIDGE_SCRIPT = String.raw`(function () {
  'use strict';

  var script = document.currentScript;
  if (!script) return;
  var params;
  try { params = new URL(script.src).searchParams; } catch (error) { return; }
  var deviceId = params.get('device') || '';
  // The script URL is shared/cached by all pages; ownership comes from the
  // containing frame URL supplied by NativeViewport, not script.src.
  var clientId = '';
  try { clientId = new URLSearchParams(location.search || '').get('md_client') || ''; } catch (error) {}

  var initialGroups = {};
  var initialUiState = null;
  var initialUnread = [];
  var initialReadCompletions;
  try {
    if (window.__DSH_MD_GROUPS__ && typeof window.__DSH_MD_GROUPS__ === 'object' && !Array.isArray(window.__DSH_MD_GROUPS__)) {
      initialGroups = window.__DSH_MD_GROUPS__;
    }
    if (window.__DSH_MD_UI_STATE__ && typeof window.__DSH_MD_UI_STATE__ === 'object' && !Array.isArray(window.__DSH_MD_UI_STATE__)) {
      initialUiState = window.__DSH_MD_UI_STATE__;
    }
    if (Array.isArray(window.__DSH_MD_UNREAD__)) initialUnread = window.__DSH_MD_UNREAD__;
    initialReadCompletions = window.__DSH_MD_READ_COMPLETIONS__;
  } catch (error) {}

  var socket = null;
  var retryTimer = null;
  var readySent = false;
  var failedReason = null;
  var captured = null;
  var lastSelection = null;
  var navigation = null;
  var navigationSeq = 0;
  var socketGeneration = 0;
  var NAVIGATION_TIMEOUT_MS = 15000;
  var lastTitle = '';
  var lastSentTitle = null;
  var titleObserver = null;
  var hasDraft = false;
  var lastSentDraft = null;
  var draftTimer = null;
  // A keep-alive page is often display:none. Read clearing must only happen
  // while this page is actually visible, or a background device would consume
  // another device's unread marker.
  var frameVisible = true;
  var visibilityObserver = null;
  var lastSentVisibility = null;
  // The parent shell knows exactly which tab/pane is active. Its postMessage
  // signal is more reliable than IntersectionObserver for display:none frames,
  // so it takes precedence once received.
  var parentVisible = null;

  // Workspace fold state is owned by the local Host. The injected prefix is
  // applied before the workspace browser first renders, so there is no
  // collapsed-then-expanded flash.
  var groups = normalizeGroups(initialGroups);
  var groupBy = normalizeGroupBy(initialUiState && initialUiState.groupBy);
  var orderBy = normalizeOrderBy(initialUiState && initialUiState.orderBy);
  var archivedFilter = normalizeArchivedFilter(initialUiState && initialUiState.archivedFilter);
  var groupSyncInstalled = false;
  var uiSendTimer = null;
  var groupEchoGuard = false;

  // Session completion reminders are owned by the local Host too; the tab strip
  // overlays that set instead of DSH's in-memory one.
  var unread = Object.create(null);
  var hostUnread = Object.create(null);
  var readCompletions = normalizeReadCompletions(initialReadCompletions);
  var pendingReads = [];
  var readRequestSequence = 0;
  var readRetryTimer = null;
  var readStateReady = false;
  var readStateVersion = 0;
  for (var initialUnreadIndex = 0; initialUnreadIndex < initialUnread.length; initialUnreadIndex += 1) {
    if (typeof initialUnread[initialUnreadIndex] === 'string' && initialUnread[initialUnreadIndex] !== '') {
      unread[initialUnread[initialUnreadIndex]] = true;
      hostUnread[initialUnread[initialUnreadIndex]] = true;
    }
  }
  var readOverlayInstalled = false;
  var readOverlayTries = 0;
  var readListeners = [];
  var mergedStatusCache = null;

  function send(message) {
    if (!socket || socket.readyState !== 1) return false;
    try { socket.send(JSON.stringify(message)); return true; } catch (error) { return false; }
  }

  // Client-plugin surface this page actually received. DSH UI features are
  // delivered by the page's own client bundle plus the remote.* namespaces it
  // mounts, so a stale, re-hosted or downgraded page can silently lack a menu
  // the remote Web UI shows. Reporting the surface lets the Host name the gap.
  var lastCapabilitySignature = null;

  function readBootCapabilities() {
    var boot = null;
    try { boot = window.__DSH_BOOT__; } catch (error) {}
    if (!boot || typeof boot !== 'object') return null;
    var release = null;
    if (boot.release && typeof boot.release === 'object') {
      release = {};
      if (typeof boot.release.version === 'string' && boot.release.version !== '') release.version = boot.release.version;
      if (typeof boot.release.commit === 'string' && boot.release.commit !== '') release.commit = boot.release.commit;
      if (release.version === undefined && release.commit === undefined) release = null;
    }
    var entries = [];
    if (Array.isArray(boot.entries)) {
      for (var index = 0; index < boot.entries.length && entries.length < 400; index += 1) {
        var entry = boot.entries[index];
        var id = entry && entry.id;
        if (typeof id === 'string' && id !== '') entries.push(id);
      }
    }
    return { release: release, entries: entries };
  }

  function readAccessCapabilities() {
    var raw = null;
    try { raw = window.__DSH_REMOTE_ACCESS__; } catch (error) {}
    if (!raw || typeof raw !== 'object' || raw.type !== 'baseline') return null;
    return { owner: raw.owner === true };
  }

  function probeRemoteNamespace(name) {
    if (!captured || typeof captured.get !== 'function') return null;
    try {
      var service = captured.get(name);
      return service !== undefined && service !== null;
    } catch (error) { return null; }
  }

  function reportCapabilities(force) {
    var boot = readBootCapabilities();
    if (!boot) return false;
    var payload = {
      type: 'capabilities',
      boot: boot,
      access: readAccessCapabilities(),
      runtimeCaptured: captured !== null,
      runtime: captured === null ? null : {
        agentTeams: probeRemoteNamespace('remote.agentTeams'),
        session: probeRemoteNamespace('remote.session'),
      },
    };
    var signature;
    try { signature = JSON.stringify(payload); } catch (error) { return false; }
    if (!force && signature === lastCapabilitySignature) return true;
    if (!send(payload)) return false;
    lastCapabilitySignature = signature;
    return true;
  }

  // The boot global is written a few head rows after this classic script and
  // the client Context is captured later, so report on a short schedule until
  // both exist and again whenever the probe result changes.
  function scheduleCapabilityReports() {
    var delays = [0, 300, 1200, 3000, 6000, 10000];
    for (var index = 0; index < delays.length; index += 1) {
      setTimeout(function () { reportCapabilities(false); }, delays[index]);
    }
  }

  function isFrameVisible() {
    var pageVisible = true;
    try { pageVisible = document.visibilityState !== 'hidden'; } catch (error) {}
    var shellVisible = parentVisible === null ? frameVisible : parentVisible;
    return shellVisible && pageVisible;
  }

  function canReadSelection() {
    return isFrameVisible() && (typeof document.hasFocus !== 'function' || document.hasFocus());
  }

  function sendVisibility(force) {
    var next = isFrameVisible();
    if (!force && next === lastSentVisibility) return;
    lastSentVisibility = next;
    send({ type: 'visibility', visible: next });
    if (next && readySent) {
      clearUnreadForSelection();
      flushReads();
      report();
    }
  }

  function installVisibilityTracking() {
    if (typeof IntersectionObserver === 'function') {
      // Start hidden until the observer confirms this frame is rendered. The
      // callback fires immediately after observe(), including for display:none.
      frameVisible = false;
      try {
        visibilityObserver = new IntersectionObserver(function (entries) {
          var entry = entries && entries[0];
          if (!entry) return;
          var next = entry.isIntersecting === true;
          if (next === frameVisible) return;
          frameVisible = next;
          sendVisibility(false);
        }, { threshold: 0 });
        visibilityObserver.observe(document.documentElement);
      } catch (error) {
        frameVisible = true;
        visibilityObserver = null;
      }
    }
    try {
      document.addEventListener('visibilitychange', function () { sendVisibility(false); });
      window.addEventListener('focus', function () { sendVisibility(true); });
    } catch (error) {}
    try {
      window.addEventListener('message', function (event) {
        var data = event && event.data;
        if (!data) return;
        if (data.__dshMdTheme === true && (data.theme === 'dark' || data.theme === 'light')) {
          try {
            if (document.body) {
              if (data.theme === 'dark') document.body.setAttribute('data-ds-dark-theme', '');
              else document.body.removeAttribute('data-ds-dark-theme');
            }
          } catch (error) {}
          return;
        }
        if (data.__dshMdVisibility !== true) return;
        var next = data.visible === true;
        if (next === parentVisible) return;
        parentVisible = next;
        sendVisibility(false);
      });
    } catch (error) {}
    sendVisibility(true);
  }

  function sanitizeTitle(value) {
    var text = '';
    try { text = String(value == null ? '' : value); } catch (error) { return ''; }
    text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return text.length > 300 ? text.slice(0, 300) : text;
  }

  function sendTitle(force) {
    if (!force && lastSentTitle === lastTitle) return;
    if (send({ type: 'title', title: lastTitle })) lastSentTitle = lastTitle;
  }

  function reportTitle() {
    var next = '';
    try { next = sanitizeTitle(document.title); } catch (error) {}
    if (next !== lastTitle) lastTitle = next;
    sendTitle(false);
  }

  var observedTitleEl = null;

  function bindTitleObserver() {
    if (typeof MutationObserver !== 'function') return;
    var titleEl = null;
    try { titleEl = document.querySelector && document.querySelector('head > title'); } catch (error) { titleEl = null; }
    if (titleObserver !== null) {
      if (titleEl && observedTitleEl === titleEl) return;
      try { titleObserver.disconnect(); } catch (error) {}
    } else {
      titleObserver = new MutationObserver(function () {
        if (!observedTitleEl || !observedTitleEl.isConnected) bindTitleObserver();
        reportTitle();
      });
    }
    observedTitleEl = titleEl || null;
    try {
      if (titleEl) {
        titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
      } else {
        titleObserver.observe(document.head || document.documentElement, {
          subtree: true,
          childList: true,
          characterData: true
        });
      }
    } catch (error) {
      titleObserver = null;
      observedTitleEl = null;
    }
  }

  function installTitleReporter() {
    bindTitleObserver();
    reportTitle();
  }

  function computeDraftDirty() {
    if (!document || typeof document.querySelectorAll !== 'function') return false;
    var nodes = null;
    try { nodes = document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'); } catch (error) { return false; }
    if (!nodes) return false;
    for (var i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      if (!el || el.disabled === true || el.readOnly === true) continue;
      if (el.getAttribute && (el.getAttribute('readonly') !== null || el.getAttribute('aria-readonly') === 'true')) continue;
      if (el.style && el.style.top === '-1000px') continue;
      var text = '';
      try {
        if (typeof el.value === 'string') text = el.value;
        else if (typeof el.textContent === 'string') text = el.textContent;
      } catch (error) { text = ''; }
      if (text && text.trim() !== '') return true;
    }
    return false;
  }

  function sendDraft(force) {
    if (!force && lastSentDraft === hasDraft) return;
    if (!force && lastSentDraft === null && hasDraft === false) return;
    if (send({ type: 'draft', dirty: hasDraft })) lastSentDraft = hasDraft;
  }

  function reportDraft() {
    var next = computeDraftDirty();
    if (next !== hasDraft) hasDraft = next;
    sendDraft(false);
  }

  function scheduleDraftCheck() {
    if (draftTimer !== null) return;
    draftTimer = setTimeout(function () {
      draftTimer = null;
      reportDraft();
    }, 250);
  }

  function installDraftTracking() {
    if (!document || typeof document.addEventListener !== 'function') return;
    var events = ['input', 'change', 'drop', 'keyup'];
    for (var i = 0; i < events.length; i += 1) {
      try { document.addEventListener(events[i], scheduleDraftCheck, true); } catch (error) {}
    }
  }

  function copyTextFallback(text) {
    var area = null;
    var selection = null;
    var previousRange = null;
    try {
      area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.left = '-1000px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      try {
        selection = document.getSelection();
        if (selection && selection.rangeCount > 0) previousRange = selection.getRangeAt(0);
      } catch (error) {}
      area.select();
      var copied = false;
      try { copied = document.execCommand('copy'); } catch (error) { copied = false; }
      try { area.remove(); } catch (error) {}
      if (selection && previousRange) {
        try {
          selection.removeAllRanges();
          selection.addRange(previousRange);
        } catch (error) {}
      }
      return copied === true;
    } catch (error) {
      try { if (area) area.remove(); } catch (cleanupError) {}
      return false;
    }
  }

  // Cross-origin iframes only receive clipboard-write when the parent delegates
  // it (the client also sets allow= on the iframe). Electron guests can still
  // deny it, so every copy gets a synchronous execCommand fallback inside the
  // page that owns the click. Without this, DSH's copy buttons silently fail.
  function installClipboardFallback() {
    var proto = null;
    try { proto = typeof Clipboard === 'function' ? Clipboard.prototype : null; } catch (error) {}
    var target = proto;
    var original = null;
    try {
      var descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'writeText');
      if (descriptor && typeof descriptor.value === 'function') original = descriptor.value;
    } catch (error) {}
    if (typeof original !== 'function') {
      try {
        var clipboard = navigator.clipboard;
        if (clipboard && typeof clipboard.writeText === 'function') {
          original = clipboard.writeText;
          target = clipboard;
        }
      } catch (error) {}
    }
    if (typeof original !== 'function' || original.__dshMdClipboard === true) return;
    var wrapped = function (text) {
      var value = '';
      try { value = String(text); } catch (error) { value = ''; }
      try {
        var pending = original.apply(this, arguments);
        if (pending && typeof pending.then === 'function') {
          return pending.then(undefined, function (error) {
            if (copyTextFallback(value)) return undefined;
            throw error;
          });
        }
        return pending;
      } catch (error) {
        if (copyTextFallback(value)) return Promise.resolve();
        throw error;
      }
    };
    wrapped.__dshMdClipboard = true;
    try {
      if (target && typeof target.writeText === 'function') {
        target.writeText = wrapped;
        return;
      }
    } catch (error) {}
    try {
      if (target && typeof Object.defineProperty === 'function') {
        Object.defineProperty(target, 'writeText', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: wrapped
        });
      }
    } catch (error) {}
  }

  function currentSelection() {
    if (!captured) return null;
    try {
      var selection = captured.uiWorkspace && captured.uiWorkspace.selection;
      if (selection && typeof selection.getSnapshot === 'function') {
        var value = selection.getSnapshot();
        if (value && typeof value.sessionId === 'string') return value.sessionId;
      }
    } catch (error) {}
    try {
      var list = captured.sessions && captured.sessions.list && captured.sessions.list.getSnapshot();
      if (list && list.byId) {
        var keys = Object.keys(list.byId);
        for (var i = 0; i < keys.length; i += 1) {
          var row = list.byId[keys[i]];
          if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0) {
            return row.id || keys[i];
          }
        }
      }
    } catch (error) {}
    return null;
  }

  function hasKnownSession(sessionId) {
    if (!captured || !captured.sessions || !captured.sessions.list || typeof captured.sessions.list.getSnapshot !== 'function') {
      return false;
    }
    try {
      var snap = captured.sessions.list.getSnapshot();
      return Boolean(snap && snap.byId && snap.byId[sessionId]);
    } catch (error) {
      return false;
    }
  }

  function report() {
    if (!readySent) return;
    var sessionId = currentSelection();
    if (sessionId !== lastSelection) {
      lastSelection = sessionId;
      send({ type: 'selection', sessionId: sessionId });
      scheduleDraftCheck();
    }
    // A completion that arrives while its conversation is already on screen
    // must not leave a reminder behind. Clearing here also covers the Host
    // snapshot that marks the Session unread a moment before this report.
    if (sessionId && unread[sessionId] === true && canReadSelection()) {
      queueRead(sessionId);
    }
  }

  function refreshSessions() {
    if (!captured || !captured.sessions || typeof captured.sessions.refresh !== 'function') return;
    try {
      var pending = captured.sessions.refresh();
      if (pending && typeof pending.catch === 'function') pending.catch(function () {});
    } catch (error) {}
  }

  function navigationError(error) {
    if (error && typeof error.message === 'string') {
      return (typeof error.code === 'string' ? error.code + ': ' : '') + error.message;
    }
    return typeof error === 'string' ? error : 'The remote Session could not open its history';
  }

  function cancelNavigation() {
    var previous = navigation;
    navigation = null;
    if (!previous) return;
    if (previous.timer !== null) clearTimeout(previous.timer);
    if (previous.poll !== null) clearInterval(previous.poll);
    if (previous.off) { try { previous.off(); } catch (error) {} }
  }

  function openSession(sessionId, requestSeq) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    var seq = typeof requestSeq === 'number' && Number.isSafeInteger(requestSeq) && requestSeq >= 0
      ? requestSeq : navigationSeq + 1;
    // Commands in one socket generation must be monotonic. A replay of the
    // same transaction is harmless; a reconnect starts a fresh generation.
    if (seq < navigationSeq) return;
    navigationSeq = seq;
    cancelNavigation();
    var tx = { sessionId: sessionId, requestSeq: seq, context: captured,
      generation: socketGeneration, timer: null, poll: null, off: null, face: null, settled: false };
    navigation = tx;
    function active() {
      return navigation === tx && tx.context === captured && tx.generation === socketGeneration && !tx.settled;
    }
    function status(state, error) {
      if (!active()) return;
      var message = { type: 'navigation', sessionId: sessionId, requestSeq: seq, openState: state };
      if (error) message.error = error;
      send(message);
      if (state !== 'loading') { tx.settled = true; cancelNavigation(); }
    }
    status('loading');
    var sessions = captured && captured.sessions;
    var workspace = captured && captured.uiWorkspace;
    if (!workspace || typeof workspace.openSession !== 'function' || !sessions || typeof sessions.binding !== 'function') {
      status('error', 'Incompatible DSH version: native navigation requires the 0.2.1-rc.5 sessions.binding/session snapshot contract');
      return;
    }
    function inspect() {
      if (!active()) return;
      try {
        var binding = sessions.binding(sessionId);
        if (!binding) return;
        var face = binding.session;
        if (!face || typeof face.getSnapshot !== 'function' || typeof face.subscribe !== 'function') {
          status('error', 'Incompatible DSH version: Session binding has no observable session snapshot');
          return;
        }
        if (face !== tx.face) {
          if (tx.off) { try { tx.off(); } catch (error) {} }
          tx.face = face;
          // Bind callbacks to the exact Session generation, not just its id.
          var off = face.subscribe(function () { if (active() && tx.face === face) inspect(); });
          if (!active()) { if (typeof off === 'function') off(); return; }
          tx.off = typeof off === 'function' ? off : null;
        }
        var snapshot = face.getSnapshot();
        if (!snapshot || snapshot.sessionId !== sessionId ||
            ['cold', 'loading', 'open', 'error'].indexOf(snapshot.openState) === -1) {
          status('error', 'Incompatible DSH version: unsupported Session snapshot/openState contract');
          return;
        }
        if (snapshot.openState === 'error') { status('error', navigationError(snapshot.openError)); return; }
        // Selection is necessary to show the target, never sufficient to prove
        // history opened. An open empty history is a valid successful Session.
        if (snapshot.openState === 'open' && currentSelection() === sessionId) status('open');
      } catch (error) { status('error', navigationError(error)); }
    }
    tx.timer = setTimeout(function () {
      status('error', 'Timed out waiting for the remote Session history to open');
    }, NAVIGATION_TIMEOUT_MS);
    // Poll only to discover/rebind a borrowed binding after startup or a local
    // Session generation replacement; history completion is observed directly.
    var opening = false;
    var refreshSettled = false;
    function run() {
      if (!active() || opening) return;
      if (!hasKnownSession(sessionId)) return;
      opening = true;
      try { workspace.openSession(sessionId); } catch (error) {
        // A reconnect can retire the manager baseline between list publication
        // and retain. Wait for the next authoritative directory notification.
        if (String(error && error.message || error).indexOf('sessions.retain: unknown session') !== -1) { opening = false; return; }
        status('error', navigationError(error)); return;
      }
      report();
      inspect();
    }
    // Observe the actual published directory, not just refresh's Promise:
    // official refresh can finish an old generation without publishing a list.
    tx.poll = setInterval(function () { if (!active()) return; if (opening) inspect(); else if (refreshSettled) run(); }, 50);
    if (!hasKnownSession(sessionId) && typeof sessions.refresh === 'function') {
      try {
        var pending = sessions.refresh();
        if (pending && typeof pending.then === 'function') { pending.then(function () { refreshSettled = true; run(); }, function (error) { status('error', navigationError(error)); }); return; }
      } catch (error) { status('error', navigationError(error)); return; }
    }
    refreshSettled = true;
    run();
  }

  function normalizeGroups(value) {
    var out = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
    var keys = Object.keys(value);
    for (var i = 0; i < keys.length && i < 1000; i += 1) {
      var key = keys[i];
      if (typeof key !== 'string' || key === '' || key.length > 256) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (typeof value[key] === 'boolean') out[key] = value[key];
    }
    return out;
  }

  function normalizeGroupBy(value) {
    return value === 'workspace' || value === 'flat' || value === 'workspace-tree' ? value : null;
  }

  function normalizeOrderBy(value) {
    return value === 'updated' || value === 'manual' ? value : null;
  }

  function normalizeArchivedFilter(value) {
    return value === 'default' || value === 'show' || value === 'only' ? value : null;
  }

  function viewState() {
    var next = { groups: groups };
    if (groupBy !== null) next.groupBy = groupBy;
    if (orderBy !== null) next.orderBy = orderBy;
    if (archivedFilter !== null) next.archivedFilter = archivedFilter;
    return next;
  }

  function sameViewState(left, right) {
    if (!left || !right) return false;
    if (left.groupBy !== right.groupBy || left.orderBy !== right.orderBy ||
        left.archivedFilter !== right.archivedFilter) return false;
    return sameGroups(left.groups || {}, right.groups || {});
  }

  function sameGroups(left, right) {
    var leftKeys = Object.keys(left);
    var rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (var i = 0; i < leftKeys.length; i += 1) {
      if (left[leftKeys[i]] !== right[leftKeys[i]]) return false;
    }
    return true;
  }

  function sendUiState() {
    if (uiSendTimer !== null) return;
    uiSendTimer = setTimeout(function () {
      uiSendTimer = null;
      send({ type: 'ui-state', state: viewState() });
    }, 120);
  }

  function currentOrders() {
    try {
      var raw = window.localStorage && window.localStorage.getItem('dsh.workspace.view.v5');
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return parsed && parsed.sessionOrderByAccount && typeof parsed.sessionOrderByAccount === 'object'
        ? parsed.sessionOrderByAccount : {};
    } catch (error) { return {}; }
  }

  function applyUiState(next, force) {
    if (!next || typeof next !== 'object') return;
    var incomingGroups = normalizeGroups(next.groups);
    var incomingGroupBy = normalizeGroupBy(next.groupBy);
    var incomingOrderBy = normalizeOrderBy(next.orderBy);
    var incomingArchivedFilter = normalizeArchivedFilter(next.archivedFilter);
    var changed = false;

    // Keep locally observed keys the Host has not reported yet: a fold click
    // may be mid-debounce when another client broadcasts its map. DSH's own
    // retainAccountKeys prunes deleted workspaces on both sides.
    var merged = {};
    var existing = Object.keys(groups);
    for (var existingIndex = 0; existingIndex < existing.length; existingIndex += 1) {
      merged[existing[existingIndex]] = groups[existing[existingIndex]];
    }
    var incomingKeys = Object.keys(incomingGroups);
    for (var incomingIndex = 0; incomingIndex < incomingKeys.length; incomingIndex += 1) {
      var incomingKey = incomingKeys[incomingIndex];
      if (merged[incomingKey] !== incomingGroups[incomingKey]) {
        merged[incomingKey] = incomingGroups[incomingKey];
        changed = true;
      }
    }
    groups = merged;

    if (incomingGroupBy !== null && incomingGroupBy !== groupBy) { groupBy = incomingGroupBy; changed = true; }
    if (incomingOrderBy !== null && incomingOrderBy !== orderBy) { orderBy = incomingOrderBy; changed = true; }
    if (incomingArchivedFilter !== null && incomingArchivedFilter !== archivedFilter) {
      archivedFilter = incomingArchivedFilter;
      changed = true;
    }
    if ((!changed && force !== true) || !captured) return;
    var workspace = captured.uiWorkspace;
    var view = workspace && workspace.view;
    if (!view) return;
    groupEchoGuard = true;
    try {
      if (typeof view.setGroupExpanded === 'function') {
        for (var i = 0; i < incomingKeys.length; i += 1) {
          try { view.setGroupExpanded(incomingKeys[i], merged[incomingKeys[i]]); } catch (error) {}
        }
      }
      if (incomingGroupBy !== null && typeof view.setGroupBy === 'function') {
        try { view.setGroupBy(incomingGroupBy); } catch (error) {}
      }
      if (incomingOrderBy !== null && typeof view.setOrderBy === 'function') {
        try { view.setOrderBy(incomingOrderBy, currentOrders()); } catch (error) {}
      }
      if (incomingArchivedFilter !== null && typeof view.setArchivedFilter === 'function') {
        try { view.setArchivedFilter(incomingArchivedFilter); } catch (error) {}
      }
    } finally {
      groupEchoGuard = false;
    }
  }

  // Older Hosts sent only the fold map; keep accepting that frame.
  function applyGroupState(next) {
    applyUiState({ groups: next });
  }

  function installGroupSync(context) {
    if (groupSyncInstalled) return true;
    var workspace = context && context.uiWorkspace;
    var view = workspace && workspace.view;
    if (!view || typeof view.setGroupExpanded !== 'function') return false;
    groupSyncInstalled = true;
    var originalSet = view.setGroupExpanded;
    view.setGroupExpanded = function (key, expanded) {
      var result = originalSet.call(this, key, expanded);
      if (!groupEchoGuard) {
        try {
          groups[String(key)] = expanded === true;
          sendUiState();
        } catch (error) {}
      }
      return result;
    };
    var originalRetain = view.retainAccountKeys;
    if (typeof originalRetain === 'function') {
      view.retainAccountKeys = function (keys) {
        var result = originalRetain.call(this, keys);
        if (!groupEchoGuard) {
          try {
            var retained = {};
            for (var i = 0; i < keys.length; i += 1) {
              var key = keys[i];
              if (Object.prototype.hasOwnProperty.call(groups, key)) retained[key] = groups[key];
            }
            groups = retained;
            sendUiState();
          } catch (error) {}
        }
        return result;
      };
    }
    function wrapMode(name) {
      var original = view[name];
      if (typeof original !== 'function') return;
      view[name] = function (value) {
        var result = original.apply(this, arguments);
        if (!groupEchoGuard) {
          if (name === 'setGroupBy') groupBy = normalizeGroupBy(value);
          else if (name === 'setOrderBy') orderBy = normalizeOrderBy(value);
          else if (name === 'setArchivedFilter') archivedFilter = normalizeArchivedFilter(value);
          sendUiState();
        }
        return result;
      };
    }
    wrapMode('setGroupBy');
    wrapMode('setOrderBy');
    wrapMode('setArchivedFilter');
    applyUiState(viewState(), true);
    return true;
  }

  // Storage-level fallback: even when a future workspace build stops going
  // through the view.setGroupExpanded action we can still observe the
  // persisted state and report it. The Host remains authoritative.
  function installStorageGroupFallback() {
    try {
      var proto = window.Storage && window.Storage.prototype;
      if (!proto || typeof proto.setItem !== 'function' || proto.setItem.__dshMdWrapped) return;
      var originalSetItem = proto.setItem;
      var wrapped = function (key, value) {
        // Capture even when the underlying write throws: some browsers block
        // third-party localStorage, and the Host mirror is still authoritative.
        try {
          if (!groupEchoGuard && typeof key === 'string' && key.indexOf('dsh.workspace.view.') === 0) {
            var parsed = JSON.parse(String(value));
            if (parsed && typeof parsed === 'object') {
              var nextState = viewState();
              if (parsed.groupExpansion && typeof parsed.groupExpansion === 'object') {
                nextState.groups = normalizeGroups(parsed.groupExpansion);
              }
              var parsedGroupBy = normalizeGroupBy(parsed.groupBy);
              var parsedOrderBy = normalizeOrderBy(parsed.orderBy);
              var parsedArchivedFilter = normalizeArchivedFilter(parsed.archivedFilter);
              if (parsedGroupBy !== null) nextState.groupBy = parsedGroupBy; else delete nextState.groupBy;
              if (parsedOrderBy !== null) nextState.orderBy = parsedOrderBy; else delete nextState.orderBy;
              if (parsedArchivedFilter !== null) nextState.archivedFilter = parsedArchivedFilter; else delete nextState.archivedFilter;
              if (!sameViewState(viewState(), nextState)) {
                groups = nextState.groups;
                groupBy = nextState.groupBy;
                orderBy = nextState.orderBy;
                archivedFilter = nextState.archivedFilter;
                sendUiState();
              }
            }
          }
        } catch (error) {}
        return originalSetItem.apply(this, arguments);
      };
      wrapped.__dshMdWrapped = true;
      proto.setItem = wrapped;
    } catch (error) {}
  }

  function sameStatusMap(left, right) {
    if (left === right) return true;
    if (!left || !right || left.size !== right.size) return false;
    var same = true;
    left.forEach(function (value, key) {
      var candidate = right.get(key);
      if (
        candidate === undefined ||
        candidate.running !== value.running ||
        candidate.pendingInteraction !== value.pendingInteraction ||
        candidate.completionUnread !== value.completionUnread
      ) {
        same = false;
      }
    });
    return same;
  }

  function mergeStatus(base) {
    if (!base || typeof base.forEach !== 'function') return new Map();
    var next = new Map();
    base.forEach(function (value, key) {
      var unreadNow = unread[key] === true;
      if (value && value.completionUnread === unreadNow) {
        next.set(key, value);
        return;
      }
      var copy = {};
      for (var field in value) copy[field] = value[field];
      copy.completionUnread = unreadNow;
      next.set(key, copy);
    });
    return next;
  }

  function notifyRead() {
    mergedStatusCache = null;
    for (var i = 0; i < readListeners.length; i += 1) {
      try { readListeners[i](); } catch (error) {}
    }
  }

  function installReadOverlay(context) {
    if (readOverlayInstalled) return true;
    var service = null;
    try { service = context && context.uiSession; } catch (error) {}
    if (!service) {
      try { service = context && typeof context.get === 'function' ? context.get('uiSession') : null; } catch (error) {}
    }
    var source = service && service.sessionStatus;
    if (!source || typeof source.getSnapshot !== 'function' || typeof source.subscribe !== 'function') return false;
    readOverlayInstalled = true;
    // 0.3 owns cross-client read acknowledgements, manual marks and errors.
    // Keep the bridge's own token ACKs without overwriting that service.
    if (source.readingReady) return true;
    var originalGet = source.getSnapshot;
    var originalSubscribe = source.subscribe;
    mergedStatusCache = null;
    source.getSnapshot = function () {
      var next = mergeStatus(originalGet.call(source));
      if (mergedStatusCache !== null && sameStatusMap(mergedStatusCache, next)) return mergedStatusCache;
      mergedStatusCache = next;
      return mergedStatusCache;
    };
    source.subscribe = function (listener) {
      var off = originalSubscribe.call(source, listener);
      readListeners.push(listener);
      return function () {
        try { off(); } catch (error) {}
        var index = readListeners.indexOf(listener);
        if (index !== -1) readListeners.splice(index, 1);
      };
    };
    return true;
  }

  function retryReadOverlay() {
    if (readOverlayInstalled || !captured) return;
    readOverlayTries += 1;
    if (readOverlayTries > 100) return;
    try {
      if (!installReadOverlay(captured)) setTimeout(retryReadOverlay, 100);
    } catch (error) {}
  }

  function normalizeReadCompletions(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    var out = Object.create(null);
    var keys = Object.keys(value);
    for (var i = 0; i < keys.length && i < 2000; i += 1) {
      var key = keys[i];
      if (key && key.length <= 512 && typeof value[key] === 'string' && value[key] && value[key].length <= 512) out[key] = value[key];
    }
    return out;
  }

  function tokenFor(sessionId) {
    return readCompletions ? readCompletions[sessionId] : undefined;
  }

  function pendingFor(sessionId, completionId) {
    for (var i = 0; i < pendingReads.length; i += 1) {
      if (pendingReads[i].sessionId === sessionId && pendingReads[i].completionId === completionId) return pendingReads[i];
    }
    return null;
  }

  function queueRead(sessionId) {
    var completionId = tokenFor(sessionId);
    if (readCompletions !== null && completionId === undefined) return;
    if (!pendingFor(sessionId, completionId)) {
      // Never evict an unacknowledged read to make room. Leave the overlay
      // unread instead; it can be consumed after an ACK frees capacity.
      if (pendingReads.length >= 256) return;
      pendingReads.push({ sessionId: sessionId, completionId: completionId,
        requestId: 'read-' + Date.now().toString(36) + '-' + (++readRequestSequence),
        attempts: 0, nextAt: 0, stateVersion: readStateVersion });
    }
    delete unread[sessionId];
    notifyRead();
    flushReads();
  }

  function flushReads() {
    if (readRetryTimer !== null) { clearTimeout(readRetryTimer); readRetryTimer = null; }
    if (!readStateReady || !socket || socket.readyState !== 1) return;
    var now = Date.now();
    var nextAt = Infinity;
    var sent = 0;
    for (var i = 0; i < pendingReads.length; i += 1) {
      var pending = pendingReads[i];
      // Tokenless legacy reads must not clear a completion after an upgrade.
      // Token-bearing stale reads are safe to replay: the Host rejects them.
      if (pending.completionId !== undefined && readCompletions === null) continue;
      if (pending.completionId === undefined && (readCompletions !== null || !hostUnread[pending.sessionId] ||
          !canReadSelection() || currentSelection() !== pending.sessionId)) continue;
      if (pending.nextAt <= now && sent < 16) {
        var message = { type: 'read', sessionId: pending.sessionId, requestId: pending.requestId };
        if (pending.completionId !== undefined) message.completionId = pending.completionId;
        // send success is NOT acceptance. Keep the exact token/request until
        // read-ack, including when read-state arrives synchronously first.
        send(message);
        pending.attempts += 1;
        pending.nextAt = now + Math.min(30000, 1000 * Math.pow(2, Math.min(pending.attempts - 1, 5)));
        sent += 1;
      }
      nextAt = Math.min(nextAt, pending.nextAt);
    }
    if (nextAt !== Infinity) readRetryTimer = setTimeout(function () {
      readRetryTimer = null;
      flushReads();
    }, Math.max(100, nextAt - Date.now()));
  }

  function applyReadAck(data) {
    if (typeof data.sessionId !== 'string' || typeof data.accepted !== 'boolean') return;
    var index = -1;
    for (var i = 0; i < pendingReads.length; i += 1) {
      var candidate = pendingReads[i];
      if (candidate.sessionId !== data.sessionId) continue;
      if (typeof data.requestId === 'string' ? candidate.requestId !== data.requestId : candidate.completionId !== data.completionId) continue;
      // Even a matching request ID cannot acknowledge a different token.
      if (candidate.completionId !== data.completionId) continue;
      index = i;
      break;
    }
    if (index === -1) return; // duplicate/late ACK is idempotent
    var pending = pendingReads[index];
    var sameCurrent = tokenFor(pending.sessionId) === pending.completionId;
    var ackToken = typeof data.currentCompletionId === 'string' && data.currentCompletionId ? data.currentCompletionId : undefined;
    var stale = ackToken !== undefined && ackToken !== pending.completionId;
    // A rejected read for a deleted/trimmed completion is terminal too: the
    // authority has no current completion and explicitly reports no unread.
    var obsolete = data.accepted === false && data.unread === false && ackToken === undefined;
    if (data.accepted || stale || obsolete) pendingReads.splice(index, 1);
    // A newer read-state wins over this ACK. In particular, a synchronous
    // Host bump must not let the old token erase the new completion.
    if (sameCurrent && pending.stateVersion === readStateVersion) {
      if (stale) {
        if (readCompletions === null) readCompletions = Object.create(null);
        readCompletions[pending.sessionId] = ackToken;
      }
      hostUnread[pending.sessionId] = data.unread === true;
      if (data.unread === true) unread[pending.sessionId] = true;
      else delete unread[pending.sessionId];
      notifyRead();
    }
    clearUnreadForSelection();
    flushReads();
  }

  function clearUnreadForSelection() {
    if (!canReadSelection()) return;
    var current = currentSelection();
    if (current && unread[current] === true) queueRead(current);
  }

  function setUnreadState(ids, completions) {
    var next = Object.create(null);
    if (Array.isArray(ids)) {
      for (var i = 0; i < ids.length && i < 2000; i += 1) {
        if (typeof ids[i] === 'string' && ids[i] !== '' && ids[i].length <= 512) next[ids[i]] = true;
      }
    }
    hostUnread = next;
    readCompletions = normalizeReadCompletions(completions);
    if (readCompletions === null) {
      // Old Hosts do not ACK. A fresh legacy snapshot that omits this session
      // confirms it is no longer unread. Retire only tokenless pending reads;
      // do not clear a later reminder or infer acceptance for token reads.
      pendingReads = pendingReads.filter(function (pending) {
        return pending.completionId !== undefined || next[pending.sessionId] === true;
      });
    }
    readStateVersion += 1;
    readStateReady = true;
    unread = Object.create(null);
    var keys = Object.keys(next);
    for (var j = 0; j < keys.length; j += 1) {
      if (!pendingFor(keys[j], tokenFor(keys[j])) || (tokenFor(keys[j]) === undefined && !isFrameVisible())) unread[keys[j]] = true;
    }
    notifyRead();
    clearUnreadForSelection();
    flushReads();
  }

  // Embedding hides the remote left sidebar when the Host frames only the
  // conversation column. The Host sends set-embedded to switch a live page
  // between the two layouts without reloading it.
  var embedded = false;
  var originalColumns = null;
  var originalSidebarVisibility = null;
  var originalSidebarPointerEvents = null;
  var embedTimer = null;
  var sidebarObserver = null;
  var sidebarScheduled = false;

  function findSidebar() {
    // CSS-module prefixes change between DSH builds, so probe from the most
    // specific selector to the most generic. A miss only degrades pane
    // embedding (the remote sidebar stays visible); it never breaks driving
    // Sessions, which goes through the captured client Context.
    var selectors = [
      '[class*="_frame"] > [class*="_sidebarCol"]',
      '[class*="_sidebarCol"]',
      '[data-side="sidebar"]',
      '[data-shell-leading]',
      'aside',
      '[role="navigation"]'
    ];
    for (var i = 0; i < selectors.length; i += 1) {
      var el = document.querySelector(selectors[i]);
      if (el) return el;
    }
    return null;
  }

  function ensureEmbeddedStyleTag() {
    try {
      if (!document.head || document.querySelector('style[data-dsh-md-pane-css="1"]')) return;
      var style = document.createElement('style');
      style.setAttribute('data-dsh-md-pane-css', '1');
      style.textContent =
        '[data-dsh-md-native-pane="1"] > [data-side="sidebar"],' +
        '[data-dsh-md-native-pane="1"] > [data-shell-leading],' +
        '[data-dsh-md-native-pane="1"] [data-conversation-header-leading] {' +
        '  display: none !important; pointer-events: none !important;' +
        '}';
      document.head.appendChild(style);
    } catch (error) {}
  }

  function applyEmbedded() {
    ensureEmbeddedStyleTag();
    var sidebar = findSidebar();
    if (!sidebar) return false;
    var frame = sidebar.parentElement;
    if (!embedded) {
      if (frame && originalColumns !== null) {
        try { frame.style.gridTemplateColumns = originalColumns; } catch (error) {}
      }
      if (originalSidebarVisibility !== null) {
        try { sidebar.style.visibility = originalSidebarVisibility; } catch (error) {}
      }
      if (originalSidebarPointerEvents !== null) {
        try { sidebar.style.pointerEvents = originalSidebarPointerEvents; } catch (error) {}
      }
      if (frame) {
        try { frame.removeAttribute('data-dsh-md-native-pane'); } catch (error) {}
      }
      originalColumns = null;
      originalSidebarVisibility = null;
      originalSidebarPointerEvents = null;
      return true;
    }

    // The sidebar is a grid item, not a floating overlay. Hiding it with
    // display:none removes that grid item, so the centre column shifts into
    // the first (collapsed 0px) track and the framed conversation becomes an
    // empty page. Keep the item in the grid and only make it invisible.
    var sidebarDisplay = 'block';
    try {
      var sidebarStyle = window.getComputedStyle(sidebar);
      if (sidebarStyle && sidebarStyle.display) sidebarDisplay = sidebarStyle.display;
    } catch (error) {}

    if (frame) {
      if (sidebarDisplay !== 'none') {
        try {
          var inline = frame.style.gridTemplateColumns || '';
          var current = inline;
          if (!current) {
            try { current = window.getComputedStyle(frame).gridTemplateColumns || ''; } catch (error) {}
          }
          var parts = current.split(/\s+/).filter(function (part) { return part !== ''; });
          if (parts.length >= 2) {
            if (parts[0] !== '0px') {
              // Remember the shell's own value (or an empty inline style, which
              // lets React/CSS resize freely after leaving the pane).
              originalColumns = inline;
              parts[0] = '0px';
              frame.style.gridTemplateColumns = parts.join(' ');
            }
          }
        } catch (error) {}
      }
      try {
        if (frame.getAttribute('data-dsh-md-native-pane') !== '1') {
          frame.setAttribute('data-dsh-md-native-pane', '1');
        }
      } catch (error) {}
    }
    if (sidebarDisplay !== 'none') {
      if (originalSidebarVisibility === null) originalSidebarVisibility = sidebar.style.visibility || '';
      if (originalSidebarPointerEvents === null) originalSidebarPointerEvents = sidebar.style.pointerEvents || '';
      try {
        sidebar.style.visibility = 'hidden';
        sidebar.style.pointerEvents = 'none';
      } catch (error) {}
    }
    return true;
  }

  var observedSidebar = null;
  var observedFrame = null;

  function bindSidebarObserverTargets() {
    if (!sidebarObserver) return;
    var sidebar = findSidebar();
    var frame = sidebar ? sidebar.parentElement : null;
    if (sidebar && observedSidebar === sidebar && observedFrame === frame) return;
    try { sidebarObserver.disconnect(); } catch (error) {}
    observedSidebar = sidebar || null;
    observedFrame = frame || null;
    try {
      if (sidebar) {
        sidebarObserver.observe(sidebar, {
          subtree: false,
          attributes: true,
          attributeFilter: ['style', 'class']
        });
        if (frame) {
          sidebarObserver.observe(frame, {
            subtree: false,
            childList: true,
            attributes: true,
            attributeFilter: ['style', 'class']
          });
        }
      } else {
        sidebarObserver.observe(document.body || document.documentElement, {
          subtree: true,
          childList: true
        });
      }
    } catch (error) {}
  }

  function startSidebarObserver() {
    if (sidebarObserver || typeof MutationObserver === 'undefined') return;
    // React can rewrite the inline grid template on resize/theme changes.
    // Reapply on an animation frame (never synchronously in the observer,
    // which would loop on our own style writes). Once the sidebar is found,
    // observe only the sidebar and frame container so conversation streaming
    // never triggers MutationObserver callbacks.
    var scheduleHide = function () {
      if (!embedded || sidebarScheduled) return;
      sidebarScheduled = true;
      var run = function () {
        sidebarScheduled = false;
        try {
          applyEmbedded();
          if (!observedSidebar || !observedSidebar.isConnected) bindSidebarObserverTargets();
        } catch (error) {}
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 16);
    };
    try {
      sidebarObserver = new MutationObserver(scheduleHide);
      bindSidebarObserverTargets();
    } catch (error) {
      sidebarObserver = null;
      observedSidebar = null;
      observedFrame = null;
    }
  }

  function stopSidebarObserver() {
    if (!sidebarObserver) return;
    try { sidebarObserver.disconnect(); } catch (error) {}
    sidebarObserver = null;
    observedSidebar = null;
    observedFrame = null;
  }

  function setEmbedded(enabled) {
    embedded = enabled === true;
    if (embedTimer !== null) {
      clearInterval(embedTimer);
      embedTimer = null;
    }
    applyEmbedded();
    if (!embedded) {
      stopSidebarObserver();
      return;
    }
    startSidebarObserver();
    var tries = 0;
    embedTimer = setInterval(function () {
      tries += 1;
      if (applyEmbedded() || tries > 80) {
        clearInterval(embedTimer);
        embedTimer = null;
      }
    }, 250);
  }

  function capture(context) {
    if (!context || captured === context) return;
    cancelNavigation();
    captured = context;
    try { installGroupSync(context); } catch (error) {}
    try { installReadOverlay(context); } catch (error) {}
    var tries = 0;
    var finish = function () {
      if (captured !== context) return;
      tries += 1;
      var workspace = captured && captured.uiWorkspace;
      var selection = workspace && workspace.selection;
      var sessions = captured && captured.sessions;
      if (!workspace || !selection || !sessions || !sessions.list) {
        if (tries < 80) { setTimeout(finish, 50); return; }
        fail('the DSH workspace/session services were not captured');
        return;
      }
      if (typeof workspace.openSession !== 'function' || typeof sessions.binding !== 'function') {
        fail('Incompatible DSH version: native navigation requires the 0.2.1-rc.5 sessions.binding contract');
        return;
      }
      try { selection.subscribe(report); } catch (error) {}
      try { sessions.list.subscribe(report); } catch (error) {}
      readySent = true;
      send({ type: 'ready', deviceId: deviceId });
      report();
      reportTitle();
      sendTitle(true);
      sendVisibility(true);
      if (!readOverlayInstalled) retryReadOverlay();
      reportCapabilities(false);
      setTimeout(function () { reportCapabilities(false); }, 1200);
    };
    finish();
  }

  function fail(reason) {
    if (readySent) return;
    failedReason = reason;
    send({ type: 'failed', error: reason });
  }

  function connect() {
    var protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      socket = new WebSocket(protocol + '//' + location.host + '/__md/bridge?device=' + encodeURIComponent(deviceId) + (clientId ? '&client=' + encodeURIComponent(clientId) : ''));
    } catch (error) {
      socket = null;
      schedule();
      return;
    }
    var connectedSocket = socket;
    socketGeneration += 1;
    navigationSeq = 0;
    socket.addEventListener('open', function () {
      if (socket !== connectedSocket) return;
      if (readySent) send({ type: 'ready', deviceId: deviceId });
      else if (failedReason) send({ type: 'failed', error: failedReason });
      report();
      reportTitle();
      sendTitle(true);
      sendVisibility(true);
      if (hasDraft) sendDraft(true);
      if (groupSyncInstalled) sendUiState();
      reportCapabilities(false);
    });
    socket.addEventListener('message', function (event) {
      if (socket !== connectedSocket) return;
      var data;
      try { data = JSON.parse(event.data); } catch (error) { return; }
      if (!data || typeof data !== 'object') return;
      if (data.type === 'open-session' && typeof data.sessionId === 'string') openSession(data.sessionId, data.requestSeq);
      else if (data.type === 'refresh') refreshSessions();
      else if (data.type === 'set-embedded') setEmbedded(data.enabled === true);
      else if (data.type === 'group-expansion') applyGroupState(data.groups);
      else if (data.type === 'ui-state') applyUiState(data.state);
      else if (data.type === 'read-state') setUnreadState(data.unreadSessionIds, data.readCompletions);
      else if (data.type === 'read-ack') applyReadAck(data);
    });
    socket.addEventListener('close', function () {
      if (socket !== connectedSocket) return;
      cancelNavigation();
      socket = null;
      readStateReady = false;
      if (readRetryTimer !== null) { clearTimeout(readRetryTimer); readRetryTimer = null; }
      for (var i = 0; i < pendingReads.length; i += 1) pendingReads[i].nextAt = 0;
      // Force a fresh selection/title/visibility report on reconnect; the
      // previous socket may have gone away before the Host persisted them.
      lastSelection = null;
      lastSentTitle = null;
      lastSentVisibility = null;
      lastSentDraft = null;
      schedule();
    });
    socket.addEventListener('error', function () {
      try { connectedSocket.close(); } catch (error) {}
    });
  }

  function schedule() {
    if (retryTimer !== null) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      connect();
    }, 1200);
  }

  // DSH's head injection defines window.__ModuleLoader__ immediately after
  // this classic script. A plain read here would be undefined, so install an
  // accessor first: the queue assignment is captured before any module script
  // runs, and the workspace registration is rewritten before it is queued.
  var loaderValue = null;

  function rewriteRegistration(record) {
    if (record && record.id === '@deepseek-ai/dsh-client-ui-workspace' && typeof record.factory === 'function') {
      var originalFactory = record.factory;
      var copy = {};
      for (var key in record) copy[key] = record[key];
      copy.factory = function (require) {
        var exports = originalFactory(require);
        // Never let instrumentation break the remote page: a frozen export or
        // a changed shape reports incompatibility without replacing the native page.
        try {
          if (exports && typeof exports.apply === 'function' && !exports.__dshMdNativeBridge) {
            var originalApply = exports.apply;
            exports.apply = function (context) {
              var result = originalApply.apply(this, arguments);
              try { capture(context); } catch (error) {}
              return result;
            };
            exports.__dshMdNativeBridge = true;
          }
        } catch (error) {}
        return exports;
      };
      return copy;
    }
    return record;
  }

  function wrapLoadSink(loader) {
    if (!loader) return;
    var current = loader.load;
    if (typeof current !== 'function' || current.__dshMdWrapped) return;
    var wrapped = function (record) {
      try { record = rewriteRegistration(record); } catch (error) {}
      return current.call(loader, record);
    };
    wrapped.__dshMdWrapped = true;
    loader.load = wrapped;
  }

  function wrapCreate(loader) {
    if (!loader || typeof loader.create !== 'function' || loader.create.__dshMdWrapped) return;
    var originalCreate = loader.create;
    var wrapped = function () {
      var result = originalCreate.apply(this, arguments);
      // create() assigns the live registration sink over loader.load; wrap the
      // new sink so application bundles loaded afterwards are intercepted.
      try { wrapLoadSink(this && typeof this.load === 'function' ? this : loader); } catch (error) {}
      return result;
    };
    wrapped.__dshMdWrapped = true;
    loader.create = wrapped;
  }

  function wrapLoader(loader) {
    if (!loader) return;
    wrapLoadSink(loader);
    wrapCreate(loader);
  }

  function installLoaderHook() {
    var existing = null;
    try { existing = window.__ModuleLoader__; } catch (error) {}
    loaderValue = existing || null;
    try {
      Object.defineProperty(window, '__ModuleLoader__', {
        configurable: true,
        enumerable: true,
        get: function () { return loaderValue; },
        set: function (value) {
          loaderValue = value;
          try { wrapLoader(value); } catch (error) {}
        }
      });
    } catch (error) {
      // A non-configurable loader means the shell ran first; wrap what exists.
    }
    if (loaderValue) {
      try { wrapLoader(loaderValue); } catch (error) {}
    }
  }

  try {
    installStorageGroupFallback();
  } catch (error) {}

  try {
    installClipboardFallback();
  } catch (error) {}

  try {
    installTitleReporter();
  } catch (error) {}

  try {
    installVisibilityTracking();
  } catch (error) {}

  try {
    installDraftTracking();
  } catch (error) {}

  try {
    installLoaderHook();
  } catch (error) {
    fail('the DSH client module loader could not be wrapped');
  }

  setTimeout(function () {
    if (!readySent) fail('Incompatible DSH version or unavailable client: the workspace service was not available within 10s');
  }, 10000);

  scheduleCapabilityReports();
  connect();
})();`

/**
 * Bound and validate one device's workspace fold state before it crosses the
 * Host/page boundary. Unknown shapes are dropped rather than injected into
 * the remote workspace store.
 */
export function sanitizeGroupState(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  let index = 0
  for (const [key, expanded] of Object.entries(value as Record<string, unknown>)) {
    if (index >= 1_000) break
    if (typeof key !== 'string' || key === '' || key.length > 256) continue
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (typeof expanded !== 'boolean') continue
    out[key] = expanded
    index += 1
  }
  return out
}

/** Bounded raw-session completion map for the Host/page boundary. */
export function sanitizeReadCompletions(value: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  for (const [key, token] of Object.entries(value).slice(0, 2_000)) {
    if (key === '' || key.length > 512 || typeof token !== 'string' || token === '' || token.length > 512) continue
    out[key] = token
  }
  return out
}

/** One bounded, control-character-free capability token (release or plugin id). */
function capabilityText(value: unknown, max = MAX_PAGE_CAPABILITY_TEXT): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.length > max) return undefined
  if (/[\u0000-\u001f\u007f\s]/u.test(text)) return undefined
  return text
}

/** Normalize one `capabilities` frame from the framed page's bridge. */
export function sanitizeNativePageCapabilities(
  value: unknown,
  now = Date.now(),
): NativePageCapabilities | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const boot = typeof record.boot === 'object' && record.boot !== null && !Array.isArray(record.boot)
    ? record.boot as Record<string, unknown>
    : undefined
  const releaseRecord = boot !== undefined
    && typeof boot.release === 'object' && boot.release !== null && !Array.isArray(boot.release)
    ? boot.release as Record<string, unknown>
    : undefined
  const version = releaseRecord === undefined ? undefined : capabilityText(releaseRecord.version)
  const commit = releaseRecord === undefined ? undefined : capabilityText(releaseRecord.commit, 64)
  const release: NativePageRelease | undefined = version === undefined && commit === undefined
    ? undefined
    : { ...(version !== undefined ? { version } : {}), ...(commit !== undefined ? { commit } : {}) }
  const clientPlugins: string[] = []
  const seen = new Set<string>()
  const rawEntries = boot !== undefined && Array.isArray(boot.entries) ? boot.entries : []
  for (const rawEntry of rawEntries) {
    if (clientPlugins.length >= MAX_PAGE_CLIENT_PLUGINS) break
    const id = capabilityText(rawEntry)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    clientPlugins.push(id)
  }
  const accessRecord = typeof record.access === 'object' && record.access !== null && !Array.isArray(record.access)
    ? record.access as Record<string, unknown>
    : undefined
  const access = accessRecord !== undefined && typeof accessRecord.owner === 'boolean'
    ? { owner: accessRecord.owner }
    : undefined
  const runtimeRecord = typeof record.runtime === 'object' && record.runtime !== null && !Array.isArray(record.runtime)
    ? record.runtime as Record<string, unknown>
    : undefined
  const probe = (name: string): boolean | null | undefined => {
    const raw = runtimeRecord?.[name]
    if (typeof raw === 'boolean') return raw
    if (raw === null) return null
    return undefined
  }
  const agentTeams = probe('agentTeams')
  const session = probe('session')
  const runtime = agentTeams === undefined && session === undefined
    ? undefined
    : {
      ...(agentTeams !== undefined ? { agentTeams } : {}),
      ...(session !== undefined ? { session } : {}),
    }
  return {
    ...(release !== undefined ? { release } : {}),
    clientPlugins,
    ...(access !== undefined ? { access } : {}),
    runtimeCaptured: record.runtimeCaptured === true,
    ...(runtime !== undefined ? { runtime } : {}),
    reportedAt: now,
  }
}

/** Serialize a value for a classic `<script>` body without closing the tag. */
function jsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

/** Initial page state served alongside the bridge script. */
export interface NativeBridgeScriptState {
  /** Explicit workspace fold state last observed by the Host. */
  readonly groups?: Readonly<Record<string, boolean>>
  /** Full Host-owned sidebar view state; preferred over `groups` when present. */
  readonly uiState?: WorkspaceViewState
  /** Raw remote Session IDs whose completion is currently unread. */
  readonly unread?: readonly string[]
  /** All current completion tokens, including already-read completions. */
  readonly readCompletions?: Readonly<Record<string, string>>
}

/**
 * Build the per-device bridge response. The state prefix runs before the
 * bridge body and before any DSH module, so the first workspace render already
 * has the Host's fold state.
 */
export function buildNativeBridgeScript(state: NativeBridgeScriptState = {}): string {
  const uiState = sanitizeWorkspaceViewState(state.uiState ?? { groups: state.groups ?? {} })
  const groups = uiState.groups
  const unread = Array.isArray(state.unread)
    ? state.unread
        .filter((id): id is string => typeof id === 'string' && id !== '' && id.length <= 512)
        .slice(0, 2_000)
    : []
  return [
    `window.__DSH_MD_GROUPS__ = ${jsonForInlineScript(groups)};`,
    `window.__DSH_MD_UI_STATE__ = ${jsonForInlineScript(uiState)};`,
    `window.__DSH_MD_UNREAD__ = ${jsonForInlineScript(unread)};`,
    ...(state.readCompletions !== undefined
      ? [`window.__DSH_MD_READ_COMPLETIONS__ = ${jsonForInlineScript(sanitizeReadCompletions(state.readCompletions))};`]
      : []),
    NATIVE_BRIDGE_SCRIPT,
  ].join('\n')
}

/** Options for {@link injectNativeBridge}. */
export interface NativeBridgeInjectionOptions {
  readonly deviceId: string
}

/**
 * Insert the bridge `<script>` as the first head child so it executes before
 * any DSH client module script.
 *
 * Idempotent: a second call on already-injected HTML returns it unchanged.
 * Falls back to an `<html>` prefix or a document prefix when the remote shell
 * has no explicit `<head>` (unusual, but never worse than dropping the bridge).
 */
export function injectNativeBridge(html: string, options: NativeBridgeInjectionOptions): string {
  if (html.includes('data-dsh-md-native-bridge')) return html
  const query = `device=${encodeURIComponent(options.deviceId)}`
  const tag = `<script data-dsh-md-native-bridge="1" src="${NATIVE_BRIDGE_SCRIPT_PATH}?${query}"></script>`
  const head = /<head(?:\s[^>]*)?>/i.exec(html)
  if (head !== null) {
    const at = head.index + head[0].length
    return `${html.slice(0, at)}${tag}${html.slice(at)}`
  }
  const htmlTag = /<html(?:\s[^>]*)?>/i.exec(html)
  if (htmlTag !== null) {
    const at = htmlTag.index + htmlTag[0].length
    return `${html.slice(0, at)}<head>${tag}</head>${html.slice(at)}`
  }
  return `${tag}${html}`
}

/** True when a proxied request path asks for the bridge script. */
export function isNativeBridgeScriptPath(pathname: string): boolean {
  return pathname === NATIVE_BRIDGE_SCRIPT_PATH
}

/** True when a proxy upgrade targets the bridge socket (not a remote API socket). */
export function isNativeBridgeSocketPath(pathname: string): boolean {
  return pathname === NATIVE_BRIDGE_SOCKET_PATH
}
