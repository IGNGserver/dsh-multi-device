import { type AppBadgeMetric, type DeviceAuthState, type DeviceCatalogCache, type DeviceConfig, DeviceId, type DeviceView, type MultiDeviceSnapshot, type MultiDeviceUiPreferences, type SshKeyEntry, type TaskbarSummaryScope, type UpsertDeviceInput, type WorkspaceViewState } from '../contract.ts';
import { type DeviceAttentionView, type SessionAttentionFact } from '../attention.ts';
import { DeviceAuthManager } from './auth.ts';
import { type StorageLockInspection } from './storage-lock.ts';
import { NativeProxyManager } from './native-proxy.ts';
import { RemoteDeviceClient } from './remote-client.ts';
/**
 * Join the remote Sessions an attention menu can open to the titles the Host
 * already holds for them.
 *
 * Pure on purpose: the catalog is only reached through `titlesFor`, which is
 * called at most once per device that actually appears in `attention`. Only
 * remote IDs are emitted — local conversations are named by the browser's own
 * Session store, which is live and knows renames first.
 */
export declare function collectAttentionSessionTitles(attention: Readonly<Record<string, DeviceAttentionView>>, titlesFor: (deviceId: DeviceId) => ReadonlyMap<string, string> | undefined): Record<string, string>;
/**
 * The SSH tunnel can be up while DSH itself still rejects the HTTP call.
 * Say so, instead of pointing the user at the private key.
 */
export declare function describeProbeFailure(status: number | undefined, input: UpsertDeviceInput): string;
/** Unknown/absent scope values fall back to the sidebar-matching default. */
export declare function sanitizeTaskbarSummaryScope(value: unknown, fallback?: TaskbarSummaryScope): TaskbarSummaryScope;
/** Unknown/absent badge metrics fall back to `actionable` (failed + pending + unread). */
export declare function sanitizeAppBadgeMetric(value: unknown, fallback?: AppBadgeMetric): AppBadgeMetric;
export declare const ACTIVE_RECONCILE_BASE_MS = 45000;
export declare const IDLE_RECONCILE_BASE_MS = 180000;
export declare function computeAdaptiveReconcileDelayMs(hasActiveWork: boolean, randomFn?: () => number): number;
export interface SessionAttentionEvent {
    readonly kind: 'completed' | 'failed' | 'pending';
    readonly sessionId: string;
    readonly deviceId: DeviceId;
    readonly deviceName: string;
    readonly title?: string;
    readonly workspace?: string;
    readonly pendingKind?: 'approval' | 'question' | 'plan-review';
}
export interface FocusSessionRequest {
    readonly deviceId: DeviceId;
    readonly sessionId?: string;
    readonly seq: number;
}
export interface ClientNotificationEvent {
    readonly kind: 'completed' | 'failed' | 'pending';
    readonly sessionId: string;
    readonly deviceId: DeviceId;
    readonly deviceName: string;
    readonly title?: string;
    readonly workspace?: string;
    readonly pendingKind?: 'approval' | 'question' | 'plan-review';
    readonly seq: number;
}
export interface LocalHostProvider {
    readonly macStatusAvailable?: boolean;
    /** Emitted only for observed runs, never on restore, token promotion or read replay. */
    readonly onSessionCompleted?: (id: string) => void;
    /** Structured event for observed completion, failure, or newly arrived pending interaction. */
    readonly onSessionEvent?: (event: SessionAttentionEvent) => void;
    /** Full persisted + live identities. Undefined means unavailable, never an authoritative empty list. */
    readonly localSessionCatalog?: (signal?: AbortSignal) => Promise<readonly SessionAttentionFact[] | undefined>;
    /** Local webserver port, used for self-loop prevention. */
    readonly localPort: () => number | undefined;
    /**
     * Local archived Session IDs (`ctx.workspaceRegistry.archivedSessionIds`).
     * Optional so registries built by older callers and tests keep working;
     * a missing provider simply means "no local Session is archived".
     */
    readonly localArchivedSessionIds?: () => readonly string[];
    /**
     * Local subagent-origin Session IDs (`session.header.origin === 'subagent'`).
     * DSH renders these under their parent, never as standalone sidebar rows.
     */
    readonly localSubagentSessionIds?: () => readonly string[];
}
/** Read-only storage/lock health included in the Diagnostics report. */
export interface DeviceStorageHealth {
    readonly dataFile: string;
    readonly secretsFile: string;
    readonly dataLock: StorageLockInspection;
    readonly secretsLock: StorageLockInspection;
}
export declare class DeviceRegistry {
    private readonly dataFilePath;
    private readonly secretsFilePath;
    private readonly localHost;
    private readonly options;
    readonly authManager: DeviceAuthManager;
    readonly nativeProxyManager: NativeProxyManager;
    private readonly configs;
    private readonly clients;
    /** Invalidates asynchronous proxy mounts when a device is updated, removed or disposed. */
    private readonly mountGenerations;
    private readonly listeners;
    private readonly eventListeners;
    private readonly projectionListeners;
    private readonly workspaceListeners;
    private readonly focusListeners;
    private readonly notificationListeners;
    private focusSeq;
    private notificationSeq;
    /** Per-browser window foreground/visibility state for notification suppression. */
    private readonly clientFocusState;
    /** Session IDs whose latest completed turn ended with an execution error (DSH 0.3+). */
    private readonly sessionFailed;
    /** Display titles extracted from the local Session projection cache. */
    private readonly localSessionTitles;
    /** Seen pending interaction event IDs to emit `pending` alerts exactly once. */
    private readonly seenPendingEvents;
    /** Navigation belongs to a browser instance, never to the Host process. */
    private readonly activeSessions;
    private revision;
    private readonly snapshotCache;
    private disposed;
    private readonly lifetime;
    private localCatalog;
    private localCatalogFresh;
    private localCatalogInflight;
    private localCatalogMutations;
    private readonly localStatus;
    private readonly localPending;
    private readonly authStates;
    /** Durable mirror of each device catalog (see {@link DeviceCatalogCache}). */
    private readonly catalogs;
    /** Why one device's summaries could not be projected into the merged `session.list`. */
    private readonly sessionListErrors;
    /**
     * Live `$events` generations that must be told to (re)publish Session
     * summaries before a Workspace row referencing them reaches the sidebar.
     */
    private readonly sessionPublishListeners;
    /** Injected Native Pane bridge lifecycle, last page selection/title, visibility, and composer draft per device. */
    private readonly nativePanes;
    /** Short-lived (60s) verified auth + protocol cache from testDeviceConnection so immediate Save skips re-probing. */
    private readonly verifiedPreflightCache;
    /** Previous connection state per device, so workspace rows are recomputed on a real transition. */
    private readonly lastDeviceStates;
    /** Host-owned fold state per device, restored into the framed page before its first render. */
    private readonly nativeGroups;
    /** Host-owned sidebar view state per scope; `local` plus one record per remote transport. */
    private readonly uiScopes;
    private uiClock;
    private readonly remoteRunningEvidence;
    private readonly completionBindings;
    private readonly completionBindingOffsets;
    private readonly sharedReadStateDirty;
    private readonly sharedReadStateFailures;
    /** Host-owned read/unread state for namespaced remote Sessions. */
    private readonly readTracker;
    /** Stable Host identity (used by the optional cross-Host state file). */
    private hostId;
    /** Identity of this Host process; clients reset their revision when it changes. */
    private readonly hostEpoch;
    /** Low-frequency catalog refresh that heals lost running-status frames. */
    private runningReconcileTimer;
    private readonly nextDeviceReconcileAt;
    private nextLocalReconcileAt;
    private uiPreferences;
    private catalogPersistTimer;
    private persistTimer;
    /** Optional cross-Host read-state polling and per-device push debounce. */
    private sharedReadStateTimer;
    private readonly sharedReadStateInFlight;
    private readonly sharedReadStateInitialized;
    private readonly sharedReadStatePushTimers;
    /** Optional Controller-to-Controller view-state files on passive SSH remotes. */
    private uiSyncTimer;
    private readonly uiSyncInFlight;
    private readonly uiSyncDirty;
    private readonly uiSyncInitialized;
    private readonly uiSyncPushTimers;
    private readonly uiSyncFailures;
    private readonly storage;
    private readonly catalogStorage;
    private stateWrite;
    private stateWriteAgain;
    private stateDirty;
    private catalogWrite;
    private catalogWriteAgain;
    private catalogDirty;
    private catalogMigrationPending;
    private catalogPersistFailures;
    private catalogPersistenceError;
    constructor(dataFilePath: string, secretsFilePath: string, localHost: LocalHostProvider, options?: {
        enableTunnels?: boolean;
        localOrigin?: () => string | undefined;
        allowDirectTransport?: boolean;
    });
    onSnapshotChanged(listener: () => void): () => void;
    onRemoteEvent(listener: (deviceId: DeviceId, frame: {
        type: 'emit';
        event: string;
        args: unknown[];
    } | {
        type: 'waterfall';
        event: string;
        eventId: string;
        agentId: string;
        request: Record<string, unknown>;
    } | {
        type: 'cancel';
        eventId: string;
    }) => void): () => void;
    onControlProjection(listener: (deviceId: DeviceId, frame: {
        sessionId: string;
        key: string;
        value: unknown;
        seq: number;
    }) => void): () => void;
    onWorkspacesChanged(listener: () => void): () => void;
    onFocusRequest(listener: (request: FocusSessionRequest) => void): () => void;
    onClientNotification(listener: (event: ClientNotificationEvent) => void): () => void;
    /** Ask attached browser/Desktop clients to switch to a device tab and optionally open a Session. */
    requestFocus(deviceId: DeviceId, sessionId?: string): FocusSessionRequest;
    /** Record whether a browser/Desktop client window is actively focused, visible, and able to display native notifications. */
    setClientWindowFocus(clientId: string, focused: boolean, visible: boolean, notificationsGranted?: boolean): void;
    /** True when any recently active window is focused on this exact device + session. */
    isSessionActivelyFocused(deviceId: DeviceId, sessionId: string): boolean;
    /** True when an attached client can natively show Web/Electron Notifications with click-to-focus. */
    hasConnectedNotificationClient(): boolean;
    emitClientNotification(event: SessionAttentionEvent): void;
    /**
     * Ask every live multiplexed `$events` generation to publish
     * `api-session/added` for the given namespaced Session ids.
     *
     * The sidebar silently skips Workspace children that have no summary in the
     * browser's Session store, so a Workspace frame must never outrun the
     * summaries it references. The `workspace/follow` stream calls
     * this before emitting any frame that carries `sessionIds`; each event
     * generation dedupes against the ids it already pushed. Cross-stream wire
     * order is not guaranteed, but the store update re-renders the row, so the
     * "expanded but empty" state can only last milliseconds, never forever.
     */
    requestSessionPublish(sessionIds: readonly string[]): void;
    onSessionPublishRequest(listener: (sessionIds: readonly string[]) => void): () => void;
    /**
     * Record that one device's summaries could not be projected into the merged
     * `session.list`. The rest of the list still ships, and the failing device
     * says why in the sidebar/diagnostics instead of silently blanking every
     * remote Workspace.
     */
    noteSessionListError(deviceId: DeviceId, message: string): void;
    /** Clear the recorded projection failure after a successful merge. */
    clearSessionListError(deviceId: DeviceId): void;
    /** Last recorded projection failure for one device, if any. */
    sessionListErrorFor(deviceId: DeviceId): string | undefined;
    /**
     * Subscribe to model-catalog scope changes. The Host re-emits DSH's
     * `llm/adapters-updated` event so the browser's shared model picker drops its
     * cached catalog and asks `session/modelCatalog` again.
     */
    /**
     * Record the Session currently rendered on the right. `requestSeq` is
     * client-monotonic so out-of-order control-plane HTTP requests cannot move
     * the scope back to a previously selected Session.
     */
    setActiveSession(sessionId: string | undefined, requestSeq?: number, clientId?: string): boolean;
    /**
     * Publish a changed selection to the owning device page, and forget the old
     * device's queued target.
     *
     * A queued target outlives the switch on purpose: the proxy replays it when
     * that page's bridge connects. It must not outlive the device actually being
     * left, or a later reconnect would re-open a conversation the user left.
     */
    private publishRemoteSelection;
    /**
     * Clear one remote Session's unread marker. Returns true when this call
     * actually removed a marker, so callers can distinguish a real transition
     * from a redundant read touch.
     */
    markSessionRead(sessionId: string, expectedCompletionId?: string): boolean;
    /**
     * Clear every unread marker owned by one device (本机 included).
     *
     * A safety valve for the one read signal the Host cannot observe — a Remote
     * page viewed outside this plugin, or a native page whose injected bridge
     * never became ready. Without it those reminders could only be cleared by
     * deleting the Session.
     *
     * @returns how many markers were actually removed.
     */
    markDeviceRead(deviceId: DeviceId): number;
    /** Clear every unread and failed marker across all devices (local and remote). */
    markAllRead(): number;
    /** Record whether a Session's latest completed turn ended with an execution error. */
    observeSessionOutcome(sessionId: string, failed: boolean): void;
    /** Local shortcut for DSH 0.3 `turn/end` / `sessionStatus`. */
    observeLocalSessionOutcome(sessionId: string, failed: boolean): void;
    private resolveSessionContext;
    private rememberPendingEvent;
    private observeRunning;
    /** Local DSH session status, observed through this Host's own event bus. */
    observeLocalSessionStatus(sessionId: string, running: boolean): void;
    /** A local live summary was added or changed; a full query supplies persisted identities. */
    observeLocalSessionAdded(fact: SessionAttentionFact): void;
    /** Internal adapter for the local gateway's still-pending requests; never persists requests. */
    observeLocalPending(requests: readonly {
        eventId: string;
        sessionId: string;
        kind: 'approval' | 'question' | 'plan-review';
    }[]): void;
    /** A query started before a detach may still include the old live Session. */
    observeLocalSessionDetached(): Promise<void>;
    /** Complete, successful persisted+live query only; failed/unavailable reads never mean deleted. */
    refreshLocalCatalog(): Promise<void>;
    /**
     * Forget Host-owned read state for a local Session DSH deleted. Remote
     * removals arrive as `api-session/removed` on the device stream.
     */
    forgetLocalSession(sessionId: string): void;
    /** Persisted fold state for one device; the bridge injection uses this map. */
    nativeGroupState(deviceId: DeviceId): Readonly<Record<string, boolean>> | undefined;
    /**
     * Accept a fold-state report from a framed page. This is deliberately not
     * part of the UI snapshot: only the device's bridge needs it, and routing it
     * through revisions would re-render every sidebar row on each fold click.
     */
    private setNativeGroupState;
    /**
     * This Host's own sidebar view state, applied by the client entry.
     *
     * Remote scopes are deliberately not part of the shell snapshot: they belong
     * to a cross-origin framed page and travel through its bridge instead.
     */
    localUiState(): WorkspaceViewState | undefined;
    /**
     * Accept a view-state report from this Host's own page.
     *
     * The browser is the only place that can observe DSH's workspace actions, so
     * it reports the resulting state here; the Host stamps fields with an HLC and
     * republishes one snapshot to every attached browser tab.
     */
    patchLocalUiState(patch: WorkspaceViewState): {
        ok: true;
        state?: WorkspaceViewState;
    } | {
        ok: false;
        error: string;
    };
    /** Scope key for one configured device; transport identity, not local id. */
    private uiScopeKey;
    /** View state sent into one framed page before its first render. */
    uiStateForDevice(deviceId: DeviceId): WorkspaceViewState | undefined;
    /** Accept a view-state report from one framed page and mirror it to peers. */
    private setDeviceUiState;
    /** Raw remote Session IDs that are unread on one device. */
    private unreadForDevice;
    private completionsForDevice;
    /** Push the new unread set to the owning device's framed page. */
    private publishUnreadState;
    /**
     * Reconcile running flags from the authoritative list. DSH can miss a
     * `api-session/status` frame across a stream gap; the list refresh still
     * carries the final flag, and a live `true -> false` there is a completion
     * for the same reason a stream event is.
     */
    private reconcileRunningForDevice;
    /**
     * Drop Host-owned read state for Sessions the device's live catalog no
     * longer lists. A deleted Session can never be read again, so keeping its
     * unread marker would pin the tab badge forever.
     */
    private pruneDeviceReadState;
    /**
     * Refresh every connected device's catalog on a slow timer.
     *
     * `session/list` is the authoritative repair path for a missed
     * `api-session/status` frame: `reconcileSessionSummaries` emits the changed
     * rows and `reconcileRunningForDevice` turns them into running transitions
     * (and prunes read state for Sessions that disappeared).
     */
    private startRunningReconcile;
    /**
     * Evaluate adaptive per-device reconcile deadlines:
     * - Active / stale / non-realtime devices reconcile every `45s ± 15%`.
     * - Quiet live 0.2 devices (`catalogFresh` & 0 running sessions) back off to `180s ± 15%`.
     * - If an idle device starts running work, its distant deadline immediately tightens back to active cadence.
     */
    tickConnectedCatalogReconcile(now?: number, randomFn?: () => number): void;
    /** Observe one remote event before it is forwarded to the local mirror. */
    private observeRemoteFrame;
    /**
     * Optional cross-Host sync. The state file lives in the remote DSH home and
     * is written only over an existing SSH transport; direct-only devices and
     * Windows remote homes are skipped rather than guessed at.
     */
    /** Seed the transition baseline from a cached catalog without marking it unread. */
    private seedRunningFromCatalog;
    /**
     * Resolve the remote DSH home without assuming the OS home is `$DSH_HOME`.
     *
     * `host.home` from DSH's ready frame is `homedir()`, not the DSH data
     * directory. Prefer the device's explicit `remoteDshHome`, then the default
     * `~/.dsh`. Non-POSIX remotes are unsupported by the SSH file transport.
     */
    private remoteDshHomeFor;
    /** One pull+push per connection once the remote home is known. */
    private maybeInitializeSharedReadState;
    private sharedReadStateTarget;
    private scheduleSharedReadStatePush;
    /** Resolve only a bounded batch of idle completions using real durable terminal events. */
    private promoteSharedCompletions;
    /** Read the remote file and merge every Host's Session entries locally. */
    private pullSharedReadState;
    /**
     * Read-merge-write one Host section. Preserving the other sections is what
     * makes several Hosts converge; the write only happens after a successful
     * read so an unreachable file cannot clobber another machine's reminders.
     */
    private pushSharedReadState;
    private mergeSharedReadDocument;
    /**
     * Optional Controller-to-Controller view-state sync.
     *
     * The remote only stores files; it never runs this plugin. Each Controller
     * owns one file, so no read-modify-write race can erase a peer's fold. The
     * files are only written when the user opts in.
     */
    private uiSyncTarget;
    private maybeInitializeUiSync;
    private scheduleUiSyncPush;
    /** Merge every peer Controller document found on one remote. */
    private pullUiSync;
    /** Write this Controller's remote scopes into one remote; never peers' files. */
    private pushUiSync;
    /** Per-field merge of peer documents; returns whether anything moved. */
    private mergeUiSyncScopes;
    private applyUiScopesToDevices;
    /** Start/stop the optional 15s Controller scan when the preference changes. */
    private syncUiSyncTimer;
    /** Start/stop the 30s remote scan when the preference changes. */
    private syncSharedReadStateTimer;
    private schedulePersist;
    /** Wait for any in-flight asynchronous state write before running a synchronous CAS mutation. */
    waitForPendingPersistence(): Promise<void>;
    /**
     * Push the Client's selected remote Session into that device's framed page.
     *
     * Opening a Session from an attention menu switches to the device tab and
     * must also take the framed page to that conversation; `NativeDeviceProxy`
     * remembers the command and replays it when the frame's bridge connects, so
     * publishing before the tab is mounted is safe.
     */
    private publishNativePaneSession;
    private paneKey;
    private setNativePaneState;
    private setNativePaneSelection;
    /** Persist the framed page's own document title for window chrome. */
    private setNativePaneTitle;
    /**
     * Track whether any framed page for this device is actually on screen.
     * Read clearing and "currently viewed" detection must not treat a hidden
     * keep-alive page as if the user were reading it.
     */
    private setNativePaneVisibility;
    /** Track whether a Keep-Alive page has unsent composer input so LRU eviction skips it. */
    private setNativePaneDraft;
    /**
     * Persist the client-plugin surface a framed page reported.
     *
     * Kept per logical browser client like selection/title: two tabs can hold
     * different page generations while the remote DSH upgrades underneath them.
     */
    private setNativePaneCapabilities;
    /** Persist the actually-bound native proxy port so the origin stays stable. */
    private persistNativeProxyPort;
    private withNativePane;
    startAll(): void;
    /**
     * Read-only storage health for support reports.
     *
     * Returns paths and the state of both lock files; never repairs a lock, never
     * reads document contents. `stale` mirrors what the next write would recover,
     * so a "Storage is busy" report can be diagnosed without stopping the Host.
     */
    storageHealth(): DeviceStorageHealth;
    dispose(): void;
    client(deviceId: DeviceId): RemoteDeviceClient | undefined;
    clientList(): RemoteDeviceClient[];
    deviceConfig(deviceId: DeviceId): DeviceConfig | undefined;
    /** Add or update a device configuration, preventing self-loops. */
    upsertDevice(input: UpsertDeviceInput): Promise<{
        ok: true;
        device: DeviceView;
    } | {
        ok: false;
        error: string;
    }>;
    removeDevice(deviceId: DeviceId): boolean;
    /** Clear transient runtime projections/panes/timers while leaving persisted catalog & read state intact. */
    private clearDeviceRuntimeTransientState;
    /** Enable or disable a configured device without losing its saved config, credentials, catalog, or read state. */
    setDeviceEnabled(deviceId: DeviceId, enabled: boolean): Promise<{
        ok: true;
        device: DeviceView;
    } | {
        ok: false;
        error: string;
    }>;
    reconnectDevice(deviceId: DeviceId): boolean;
    /** Current native-mode credential state for one device. */
    authStateOf(deviceId: DeviceId): DeviceAuthState;
    private setAuthState;
    private withAuthState;
    /**
     * Re-authenticate one device on user request. An explicit credential (launch
     * URL/token) replaces the stored one; otherwise the SSH bootstrap path runs
     * again. Always forces a fresh cookie so a rotated remote secret recovers.
     */
    authenticateDevice(deviceId: DeviceId, credential?: string): Promise<{
        ok: true;
        authState: DeviceAuthState;
    } | {
        ok: false;
        error: string;
    }>;
    /** List local private-key candidates for the add/edit device form. */
    listSshKeys(): SshKeyEntry[];
    private preflightCacheKey;
    private storePreflightCache;
    private consumePreflightCache;
    /** Test reachability & authentication of a candidate device without saving it. */
    testDeviceConnection(input: UpsertDeviceInput): Promise<{
        ok: true;
        protocolVersion: string;
        remoteDshVersion?: string;
        latencyMs: number;
    } | {
        ok: false;
        error: string;
    }>;
    /**
     * Local archived Session IDs. A missing provider (older callers, tests that
     * do not care) or a stale controller simply means "nothing archived", so a
     * read failure must never break the whole snapshot.
     */
    private localArchivedIds;
    /** Local subagent-origin Session IDs; same failure policy as {@link localArchivedIds}. */
    private localSubagentIds;
    /** Build the complete snapshot for the Client UI. */
    snapshot(clientId?: string): MultiDeviceSnapshot;
    /** Persisted display preferences (Snapshot also carries them under `ui`). */
    ui(): MultiDeviceUiPreferences;
    /** Update and persist display preferences; unknown keys are ignored by the type. */
    updateUiPreferences(patch: Partial<MultiDeviceUiPreferences>): MultiDeviceUiPreferences;
    /**
     * Wait for a device to become reachable, bounded by `timeoutMs`.
     *
     * The local machine is always reachable; an unconfigured or disabled device
     * answers false immediately. Callers use this before opening a Session so a
     * tunnel that is still coming back up does not surface as a transport error.
     */
    waitForDeviceConnected(deviceId: DeviceId, signal: AbortSignal, timeoutMs: number): Promise<boolean>;
    /** Resolve which remote client owns a given namespaced session ID. */
    resolveSessionOwner(sessionId: string): {
        client: RemoteDeviceClient;
        rawSessionId: string;
    } | undefined;
    private hydrateConfig;
    private mountClient;
    private isSelfLoop;
    private bumpRevision;
    private notifyWorkspacesChanged;
    private loadFromDisk;
    /** Persisted catalog of one device (hydrated cache or the last capture). */
    deviceCatalog(deviceId: DeviceId): DeviceCatalogCache | undefined;
    /**
     * Replace the persisted catalog of one device. Used for hydration and by
     * tests; live clients are captured through {@link scheduleCatalogPersist}.
     */
    setDeviceCatalog(cache: DeviceCatalogCache): void;
    /**
     * Capture every live client's catalog and write it to disk. Debounced: the
     * session/workspace streams can burst many changes per turn, and the file is
     * rewritten atomically on each save.
     */
    private scheduleCatalogPersist;
    /** Coalesce bursts into the newest document while one async write is active. */
    private persistCatalogsAsync;
    /** Coalesce steady-state read/UI/port updates off the Node event loop. */
    private persistStateAsync;
    /** Wait for the final asynchronous state and catalog writes during Host shutdown. */
    flushPersistence(): Promise<void>;
    /** Copy each client's current catalog into the durable map. */
    private flushCatalogCache;
    private buildPersistedDocument;
    saveToDisk(): void;
}
