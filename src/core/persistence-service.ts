// PersistenceService: multi-file, sync-friendly storage + the conflict-free merge
// orchestration. No `obsidian` import — file I/O goes through an injected vault
// adapter (AppLike), platform info is injected, and Obsidian-side effects are
// collaborator methods. This keeps all merge business logic headless-testable.
//
// Storage layout (settled constraint):
//   {vault}/.obsidian/plugins/workspace-mgr/data.json                    (SYNCED: settings + sessions)
//   {vault}/.obsidian/plugins/workspace-mgr/sessions/{session_id}.json   (local mirror, per session)
//   {vault}/.obsidian/plugins/workspace-mgr/sessions/index.json          (local mirror index)
// The legacy workspace-plus-plus location is never read or written.
//
// data.json is the source of truth. Obsidian Sync carries exactly four files
// out of a plugin folder — manifest.json, main.js, styles.css, data.json — so
// nothing under sessions/ can ever cross devices. The multi-file store is kept
// as the local mirror: it holds the full sessions *including* version history,
// which is deliberately excluded from the synced payload (see sync.ts).
import * as i18n from '../i18n';
import { generateId, hashString, isSafeSessionId } from './utils';
import { DEFAULT_DATA } from './default-data';
import {
    buildSyncedSessionPayload,
    cloneJson,
    collectSessionHistory,
    getPersistStamp,
    getSessionModified,
    isSessionDataShape,
    isSessionTombstoned,
    mergeDiscoveredSessions,
    mergeObjectWithLocalDeletes,
    mergeOrder,
    mergeOrderWithWinner,
    mergeSessionTombstones,
    normalizeSessionTombstones,
    pickOrderWinner,
    reattachSessionHistory,
    type SessionTombstones,
} from './sync';
import { mergeRibbonLock, normalizeRibbonLock, type RibbonLock } from './ribbon-lock';
import type { AppLike } from './host';
import type { Session, SessionData } from './types';

/** The `groupOrder` id that stands for the Ungrouped block. */
const UNGROUPED_ORDER_ID = '__all__';
const SESSION_FILE_MTIME_EPSILON_MS = 25;
const BACKUP_ROTATION_INTERVAL = 3600000; // 1 hour

const SESSION_KEYS = [
    'activeSessionId',
    'sessions',
    'sessionOrder',
    'groups',
    'groupOrder',
    'sessionOrderModified',
    'groupOrderModified',
    'sessionGroups',
    'activeGroupId',
    'deletedSessions',
    'ribbonLock',
] as const;

const SETTINGS_KEYS = [
    'language', 'previewNext', 'previewPrevious', 'confirmDeleteByHotkey', 'autoSaveOnSwitch',
    'warnOnUnsavedSwitch', 'highlightUnsavedSessionChanges', 'restoreSidebars', 'statusBarQuickSwitcher',
    'statusBarModScrollSwitch', 'groupFeatureEnabled', 'macMenuBarEnabled', 'overlayDefaultFocus', 'searchOverlayPosition',
    'searchOverlaySize', 'versionHistoryEnabled', 'versionHistorySnapshotInterval', 'versionHistoryCtrlRmbRestore',
    'versionHistoryConfirmRestore', 'statusBarScrollPreset', 'statusBarScrollModifierMode', 'statusBarScrollThreshold',
    'statusBarScrollCooldownMs', 'statusBarScrollResetMs', 'statusBarScrollInvert', 'statusBarActions',
    'confirmQuickActions', 'showFilterInput', 'showActiveSwitchCommand', 'numberedSwitchCommands',
    'statusBarNameColorLight', 'statusBarNameColorDark', 'unsavedHighlightColorLight', 'unsavedHighlightColorDark',
    'ribbonSyncToFutureSessions', 'syncedRibbonHiddenItems', 'ribbonLockUnknownItems', 'ribbonLockAnnouncedIds',
    'windowRestoreMode',
    'menuBarNameColorLight', 'menuBarNameColorDark',
];

export interface PlatformLike {
    isAndroidApp?: boolean;
    isIosApp?: boolean;
    isMacOS?: boolean;
    isWin?: boolean;
    isLinux?: boolean;
    isMobileApp?: boolean;
    isMobile?: boolean;
    isDesktopApp?: boolean;
    isDesktop?: boolean;
}

export interface ManifestLike {
    id: string;
    dir: string;
}

interface JsonReadResult {
    exists: boolean;
    data: unknown;
    error: unknown;
}

interface NormalizedSessionData {
    activeSessionId: string | null;
    sessions: Record<string, Session>;
    sessionOrder: string[];
    groups: Record<string, { id: string; name: string }>;
    groupOrder: string[];
    sessionOrderModified: number;
    groupOrderModified: number;
    sessionGroups: Record<string, string[]>;
    activeGroupId: string | null;
    deletedSessions: SessionTombstones;
    /** Present only when a lock exists, so lock-free data keeps its old shape. */
    ribbonLock?: RibbonLock;
}

function orderStamp(value: unknown): number {
    return typeof value === 'number' && isFinite(value) ? value : 0;
}

function pickKeys<T extends Record<string, unknown>>(data: T | undefined, keys: readonly string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (!data) return out;
    for (const key of keys) {
        if (data[key] !== undefined) out[key] = data[key];
    }
    return out;
}

function hasNonEmptySessions(data: unknown): boolean {
    const d = data as SessionData | undefined;
    return !!(d && d.sessions && typeof d.sessions === 'object' && Object.keys(d.sessions).length > 0);
}

/** What PersistenceService needs from SessionService and the shell; all required. */
export interface PersistenceDeps {
    syncSessionOrder(): void;
    normalizeGroupFeatureState(): void;
    updateStatusBar(): void;
    syncSessionCommands(): void;
    clearVersionHistoryEntries(): boolean;
    resetSessionsToDefault(): Promise<unknown>;
    notify(message: string): void;
    /** Write data.json (Obsidian's saveData in the shell). */
    saveSettings(): Promise<unknown>;
}

// The injected collaborators become members of the service.
export interface PersistenceService extends PersistenceDeps {}

export class PersistenceService {
    data!: SessionData;
    app!: AppLike;
    manifest!: ManifestLike;
    platform: PlatformLike = {};
    globalSettings: Record<string, unknown> | null = null;
    useLocalSettings = false;

    _sessionStorageStamp = 0;
    _sessionStorageMtime = 0;
    _sessionStorageComparableData: NormalizedSessionData | null = null;
    _sessionStorageDataJson = '';
    _lastPersistStamp = 0;
    /** JSON of the session payload last written to / read from data.json. */
    _dataJsonSessionJson = '';
    _lastRotationBackupAt = 0;
    private _persistQueue: Promise<unknown> | null = null;
    /** Session id -> hash of the mirror file last written, to skip unchanged ones. */
    private _mirrorHashes = new Map<string, number>();
    /** Kinds of write failure already shown; cleared when that write works again. */
    private _notifiedFailures = new Set<string>();
    _refreshOverlaySessions?: () => void;

    constructor(deps: PersistenceDeps) {
        Object.assign(this, deps);
    }

    /** Log a local-file failure, and tell the user the first time it happens. */
    private reportWriteFailure(kind: 'mirror' | 'backup', error: unknown): void {
        console.error('[workspace-mgr] ' + kind + ' write failed', error);
        if (this._notifiedFailures.has(kind)) return;
        this._notifiedFailures.add(kind);
        this.notify(kind === 'mirror' ? i18n.L.mirrorWriteFailed : i18n.L.backupWriteFailed);
    }

    // ========================================================================
    // Paths (multi-file layout under the plugin directory)
    // ========================================================================
    getSessionsDirPath(): string {
        return this.manifest.dir + '/sessions';
    }
    getIndexPath(): string {
        return this.getSessionsDirPath() + '/index.json';
    }
    /** Primary "sessions storage" path used by the sync methods = the index. */
    getSessionsPath(): string {
        return this.getIndexPath();
    }
    getSessionsBackupPath(): string {
        return this.getSessionsDirPath() + '/index.backup.json';
    }
    getSessionFilePath(sessionId: string): string {
        return this.getSessionsDirPath() + '/' + sessionId + '.json';
    }
    getBackupPath(): string {
        return this.manifest.dir + '/data.backup.json';
    }
    getBackupsDirPath(): string {
        return this.manifest.dir + '/backups';
    }
    getRotationBackupPath(generation: number): string {
        return this.getBackupsDirPath() + '/sessions.' + generation + '.json';
    }
    getBackupFilePaths(): string[] {
        return [
            this.getSessionsBackupPath(),
            this.getBackupPath(),
            this.getRotationBackupPath(1),
            this.getRotationBackupPath(2),
            this.getRotationBackupPath(3),
        ];
    }

    // ========================================================================
    // Normalization / extraction
    // ========================================================================
    normalizeSessionData(raw: Partial<SessionData> | undefined): NormalizedSessionData {
        const rawSessions = raw && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
        const deletedSessions = normalizeSessionTombstones(raw && raw.deletedSessions);
        // Drop tombstoned sessions, and ids that are not safe as file names (the
        // mirror writes {id}.json). Only copy the map when something is dropped,
        // so the common case keeps the caller's object identity.
        const unsafeIds = Object.keys(rawSessions).filter((id) => !isSafeSessionId(id));
        if (unsafeIds.length > 0) console.warn('[workspace-mgr] ignored sessions with unsafe ids', unsafeIds);
        const droppedIds = Object.keys(rawSessions).filter(
            (id) => unsafeIds.indexOf(id) !== -1 || isSessionTombstoned(rawSessions[id], id, deletedSessions),
        );
        let sessions = rawSessions;
        if (droppedIds.length > 0) {
            sessions = {};
            for (const id of Object.keys(rawSessions)) {
                if (droppedIds.indexOf(id) === -1) sessions[id] = rawSessions[id];
            }
        }
        const rawOrder = Array.isArray(raw && raw.sessionOrder) ? (raw!.sessionOrder as string[]) : Object.keys(sessions);
        const seen: Record<string, boolean> = {};
        const order: string[] = [];
        for (const id of rawOrder) {
            if (!sessions[id] || seen[id]) continue;
            seen[id] = true;
            order.push(id);
        }
        for (const id of Object.keys(sessions)) {
            if (seen[id]) continue;
            seen[id] = true;
            order.push(id);
        }

        let active = raw && typeof raw.activeSessionId === 'string' ? raw.activeSessionId : null;
        if (active && !sessions[active]) active = null;
        if (!active && order.length > 0) active = order[0];

        const groups = raw && raw.groups && typeof raw.groups === 'object' ? raw.groups : {};
        const rawGroupOrder = Array.isArray(raw && raw.groupOrder) ? (raw!.groupOrder as string[]) : Object.keys(groups);
        const seenGroups: Record<string, boolean> = {};
        const groupOrder: string[] = [];
        for (const gid of rawGroupOrder) {
            if (gid !== UNGROUPED_ORDER_ID && !groups[gid]) continue;
            if (seenGroups[gid]) continue;
            seenGroups[gid] = true;
            groupOrder.push(gid);
        }
        for (const gid of Object.keys(groups)) {
            if (seenGroups[gid]) continue;
            seenGroups[gid] = true;
            groupOrder.push(gid);
        }

        const sessionGroups = raw && raw.sessionGroups && typeof raw.sessionGroups === 'object' ? raw.sessionGroups : {};
        const sessionGroupsCleaned: Record<string, string[]> = {};
        for (const sid of Object.keys(sessionGroups)) {
            if (!sessions[sid]) continue;
            const gids = Array.isArray(sessionGroups[sid]) ? sessionGroups[sid] : [];
            const validGids = gids.filter((g) => !!groups[g]);
            if (validGids.length > 0) sessionGroupsCleaned[sid] = validGids;
        }

        const activeGroupId =
            raw && typeof raw.activeGroupId === 'string' && groups[raw.activeGroupId] ? raw.activeGroupId : null;

        const ribbonLock = normalizeRibbonLock(raw && raw.ribbonLock);
        return {
            ...(ribbonLock ? { ribbonLock } : {}),
            activeSessionId: active,
            sessions,
            sessionOrder: order,
            groups,
            groupOrder,
            sessionOrderModified: orderStamp(raw && raw.sessionOrderModified),
            groupOrderModified: orderStamp(raw && raw.groupOrderModified),
            sessionGroups: sessionGroupsCleaned,
            activeGroupId,
            deletedSessions,
        };
    }

    extractSessionData(data: Partial<SessionData> | undefined): NormalizedSessionData {
        return this.normalizeSessionData(pickKeys(data as Record<string, unknown>, SESSION_KEYS) as Partial<SessionData>);
    }

    extractSettingsData(data: Partial<SessionData> | undefined): Record<string, unknown> {
        return pickKeys(data as Record<string, unknown>, SETTINGS_KEYS);
    }

    getDefaultSettingsData(): Record<string, unknown> {
        return pickKeys(DEFAULT_DATA as unknown as Record<string, unknown>, SETTINGS_KEYS);
    }

    getDefaultSessionData(): Record<string, unknown> {
        return pickKeys(DEFAULT_DATA as unknown as Record<string, unknown>, SESSION_KEYS);
    }

    // ========================================================================
    // Comparable-state tracking (baseline for merges)
    // ========================================================================
    getComparableSessionData(data: Partial<SessionData> | undefined): Pick<
        NormalizedSessionData,
        'sessions' | 'sessionOrder' | 'groups' | 'groupOrder' | 'sessionGroups'
    > {
        const n = this.normalizeSessionData(data || {});
        return {
            sessions: n.sessions || {},
            sessionOrder: n.sessionOrder || [],
            groups: n.groups || {},
            groupOrder: n.groupOrder || [],
            sessionGroups: n.sessionGroups || {},
        };
    }

    getComparableSessionDataJson(data: Partial<SessionData> | undefined): string {
        return JSON.stringify(this.getComparableSessionData(data));
    }

    recordSessionStorageState(stamp: number, mtime: number, data?: Partial<SessionData>): void {
        this._sessionStorageStamp = typeof stamp === 'number' && isFinite(stamp) ? stamp : 0;
        this._sessionStorageMtime = typeof mtime === 'number' && isFinite(mtime) ? mtime : 0;
        if (data) {
            const comparable = this.getComparableSessionData(data);
            this._sessionStorageComparableData = cloneJson(comparable) as unknown as NormalizedSessionData;
            this._sessionStorageDataJson = JSON.stringify(comparable);
        }
    }

    recordSessionDataStored(sessionData: Partial<SessionData>): Promise<boolean> {
        const stamp = getPersistStamp(sessionData);
        this.recordSessionStorageState(stamp, Date.now(), sessionData);
        return this.getFileMtime(this.getSessionsPath())
            .then((mtime) => {
                this.recordSessionStorageState(stamp, mtime || this._sessionStorageMtime || 0, sessionData);
                return true;
            })
            .catch(() => true);
    }

    getSessionStorageInfo(): Promise<{ exists: boolean; valid: boolean; data: unknown; stamp: number; mtime: number; path: string }> {
        const path = this.getSessionsPath();
        return Promise.all([this.readJsonIfExists(path), this.getFileMtime(path)]).then(([res, mtime]) => {
            const valid = !!(res.exists && !res.error && isSessionDataShape(res.data));
            return {
                exists: !!res.exists,
                valid,
                data: valid ? res.data : null,
                stamp: valid ? getPersistStamp(res.data) : 0,
                mtime: mtime || 0,
                path,
            };
        });
    }

    isSessionStorageInfoNewer(info: { valid: boolean; stamp: number; mtime: number } | null): boolean {
        if (!info || !info.valid) return false;
        const currentStamp = this._sessionStorageStamp || 0;
        const currentMtime = this._sessionStorageMtime || 0;
        const nextStamp = info.stamp || 0;
        const nextMtime = info.mtime || 0;
        if (nextStamp && currentStamp) {
            if (nextStamp > currentStamp) return true;
            if (nextStamp < currentStamp) return false;
        } else if (nextStamp && !currentStamp) {
            return true;
        }
        return nextMtime > currentMtime + SESSION_FILE_MTIME_EPSILON_MS;
    }

    hasLocalSessionChangesSinceStorage(): boolean {
        if (!this._sessionStorageDataJson) return false;
        return this.getComparableSessionDataJson(this.data || {}) !== this._sessionStorageDataJson;
    }

    // ========================================================================
    // Merge (union-merge index, last-writer-wins by modified, local deletes)
    // ========================================================================
    mergeExternalSessionDataForWrite(externalData: Partial<SessionData>): NormalizedSessionData {
        const local = this.extractSessionData(this.data || {});
        const external = this.normalizeSessionData(externalData || {});
        const baseline = this._sessionStorageComparableData || ({} as Partial<NormalizedSessionData>);
        const baselineSessions = baseline.sessions || {};
        const localSessions = local.sessions || {};
        const externalSessions = external.sessions || {};
        const mergedSessions: Record<string, Session> = {};

        for (const id of Object.keys(externalSessions)) {
            if (
                baselineSessions[id] &&
                !localSessions[id] &&
                getSessionModified(externalSessions[id]) <= getSessionModified(baselineSessions[id])
            ) {
                continue;
            }
            mergedSessions[id] = cloneJson(externalSessions[id]);
        }
        for (const id of Object.keys(localSessions)) {
            if (!mergedSessions[id]) {
                mergedSessions[id] = cloneJson(localSessions[id]);
                continue;
            }
            if (getSessionModified(localSessions[id]) >= getSessionModified(mergedSessions[id])) {
                mergedSessions[id] = cloneJson(localSessions[id]);
            }
        }

        const groups = mergeObjectWithLocalDeletes(external.groups, local.groups, baseline.groups);
        const sessionGroups = mergeObjectWithLocalDeletes(external.sessionGroups, local.sessionGroups, baseline.sessionGroups);

        // Orders are three-way merged: a reorder made on only one side survives
        // instead of the incoming copy always winning (which let a stale device
        // undo a reorder), and the Ungrouped block keeps its place.
        const sessionWinner = pickOrderWinner(
            { order: local.sessionOrder, modified: local.sessionOrderModified },
            { order: external.sessionOrder, modified: external.sessionOrderModified },
            baseline.sessionOrder,
        );
        const groupWinner = pickOrderWinner(
            { order: local.groupOrder, modified: local.groupOrderModified },
            { order: external.groupOrder, modified: external.groupOrderModified },
            baseline.groupOrder,
        );
        const sessionOrder =
            sessionWinner === 'local'
                ? mergeOrder(local.sessionOrder, external.sessionOrder, mergedSessions)
                : mergeOrder(external.sessionOrder, local.sessionOrder, mergedSessions);
        const groupOrder =
            groupWinner === 'local'
                ? mergeOrderWithWinner(local.groupOrder, external.groupOrder, groups, [UNGROUPED_ORDER_ID])
                : mergeOrderWithWinner(external.groupOrder, local.groupOrder, groups, [UNGROUPED_ORDER_ID]);

        return this.normalizeSessionData({
            ribbonLock: mergeRibbonLock(local.ribbonLock, external.ribbonLock),
            activeSessionId: local.activeSessionId || external.activeSessionId,
            sessions: mergedSessions,
            sessionOrder,
            sessionOrderModified: Math.max(local.sessionOrderModified, external.sessionOrderModified),
            groups,
            groupOrder,
            groupOrderModified: Math.max(local.groupOrderModified, external.groupOrderModified),
            sessionGroups,
            activeGroupId: local.activeGroupId || external.activeGroupId,
            deletedSessions: mergeSessionTombstones(external.deletedSessions, local.deletedSessions),
        } as Partial<SessionData>);
    }

    applySessionDataFromStorage(sessionData: Partial<SessionData> | null, options?: { mergeLocal?: boolean }): boolean {
        const opts = options || {};
        if (!sessionData) return false;

        const localActiveSessionId = this.data && this.data.activeSessionId;
        const localActiveGroupId = this.data && this.data.activeGroupId;
        const next = opts.mergeLocal
            ? this.mergeExternalSessionDataForWrite(sessionData)
            : this.normalizeSessionData(sessionData);

        this.data.sessions = next.sessions || {};
        this.data.sessionOrder = next.sessionOrder || [];
        this.data.groups = next.groups || {};
        this.data.groupOrder = next.groupOrder || [];
        this.data.sessionOrderModified = next.sessionOrderModified || 0;
        this.data.groupOrderModified = next.groupOrderModified || 0;
        this.data.sessionGroups = next.sessionGroups || {};
        this.data.deletedSessions = next.deletedSessions || {};
        this.data.ribbonLock = next.ribbonLock || null;

        if (localActiveSessionId && this.data.sessions[localActiveSessionId]) {
            this.data.activeSessionId = localActiveSessionId;
        } else if (next.activeSessionId && this.data.sessions[next.activeSessionId]) {
            this.data.activeSessionId = next.activeSessionId;
        } else {
            this.data.activeSessionId = this.data.sessionOrder[0] || Object.keys(this.data.sessions)[0] || null;
        }

        if (localActiveGroupId && this.data.groups[localActiveGroupId]) {
            this.data.activeGroupId = localActiveGroupId;
        } else if (next.activeGroupId && this.data.groups[next.activeGroupId]) {
            this.data.activeGroupId = next.activeGroupId;
        } else {
            this.data.activeGroupId = null;
        }

        this.syncSessionOrder();
        this.normalizeGroupFeatureState();
        this.updateStatusBar();
        this.syncSessionCommands();
        if (typeof this._refreshOverlaySessions === 'function') this._refreshOverlaySessions();
        return true;
    }

    reloadExternalSessionStorageIfChanged(options?: { force?: boolean; mergeLocal?: boolean }): Promise<boolean> {
        const opts = options || {};
        return this.getSessionStorageInfo()
            .then((info) => {
                if (!opts.force && !this.isSessionStorageInfoNewer(info)) return false;
                const mergeLocal = !!opts.mergeLocal && this.hasLocalSessionChangesSinceStorage();
                const previousComparable = this._sessionStorageComparableData
                    ? (cloneJson(this._sessionStorageComparableData) as NormalizedSessionData)
                    : null;
                const previousComparableJson = this._sessionStorageDataJson || '';
                return this.loadSessionDataFromStorage().then((sessionData) => {
                    if (!sessionData) return false;
                    const externalComparable = this._sessionStorageComparableData
                        ? (cloneJson(this._sessionStorageComparableData) as NormalizedSessionData)
                        : null;
                    const externalComparableJson = this._sessionStorageDataJson || '';
                    if (mergeLocal && previousComparable) {
                        this._sessionStorageComparableData = previousComparable;
                        this._sessionStorageDataJson = previousComparableJson;
                    }
                    const applied = this.applySessionDataFromStorage(sessionData, { mergeLocal });
                    if (mergeLocal && externalComparable) {
                        this._sessionStorageComparableData = externalComparable;
                        this._sessionStorageDataJson = externalComparableJson;
                    }
                    return applied;
                });
            })
            .catch(() => false);
    }

    // ========================================================================
    // Adapter helpers
    // ========================================================================
    private adapter() {
        if (!this.app.vault) throw new Error('vault adapter unavailable');
        return this.app.vault.adapter;
    }

    ensureDir(path: string): Promise<void> {
        const adapter = this.adapter();
        return adapter.exists(path).then((exists) => {
            if (exists) return;
            return (adapter.mkdir ? adapter.mkdir(path) : Promise.resolve()).catch(() =>
                adapter.exists(path).then((existsAfter) => {
                    if (!existsAfter) throw new Error('Failed to create directory: ' + path);
                }),
            );
        });
    }

    getFileMtime(path: string): Promise<number> {
        const adapter = this.adapter();
        if (!adapter.stat) return Promise.resolve(0);
        return adapter
            .stat(path)
            .then((stat) => (stat && typeof stat.mtime === 'number' ? stat.mtime : 0))
            .catch(() => 0);
    }

    readJsonIfExists(path: string): Promise<JsonReadResult> {
        const adapter = this.adapter();
        return adapter.exists(path).then((exists) => {
            if (!exists) return { exists: false, data: null, error: null };
            return adapter
                .read!(path)
                .then((raw) => {
                    try {
                        return { exists: true, data: JSON.parse(raw), error: null };
                    } catch (e) {
                        return { exists: true, data: null, error: e };
                    }
                })
                .catch((e) => ({ exists: true, data: null, error: e }));
        });
    }

    writeJson(path: string, data: unknown, pretty?: boolean): Promise<void> {
        const json = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
        return this.adapter().write!(path, json);
    }

    writeJsonWithBackup(path: string, backupPath: string, data: unknown, pretty?: boolean): Promise<void> {
        return this.writeJson(backupPath, data, pretty).then(() => this.writeJson(path, data, pretty));
    }

    removeIfExists(path: string): Promise<void> {
        const adapter = this.adapter();
        return adapter.exists(path).then((exists) => {
            if (!exists) return;
            return adapter.remove(path).catch((error) => console.warn('[workspace-mgr] could not remove ' + path, error));
        });
    }

    // ========================================================================
    // Multi-file load: index.json + orphan discovery
    // ========================================================================
    /**
     * Scan the sessions directory for {id}.json files not present in `intoData`
     * and union-merge them (reconciling id collisions by modified-time with
     * duplicate-on-conflict). Never deletes a session.
     */
    scanAndMergeOrphanSessions(intoData: SessionData): Promise<SessionData> {
        const adapter = this.adapter();
        if (!adapter.list) return Promise.resolve(intoData);
        const dir = this.getSessionsDirPath();
        return adapter
            .list(dir)
            .then((listed) => {
                const files = (listed && listed.files) || [];
                const sessionFiles = files.filter((p) => /\/[^/]+\.json$/i.test(p) && p !== this.getIndexPath() && p !== this.getSessionsBackupPath());
                return Promise.all(
                    sessionFiles.map((p) =>
                        this.readJsonIfExists(p).then((res) => (res.exists && !res.error ? (res.data as Session) : null)),
                    ),
                );
            })
            .then((sessions) => {
                const tombstones = normalizeSessionTombstones(intoData.deletedSessions);
                const discovered = sessions.filter(
                    (s): s is Session => !!s && isSafeSessionId(s.id) && !isSessionTombstoned(s, s.id, tombstones),
                );
                if (discovered.length === 0) return intoData;
                const { merged } = mergeDiscoveredSessions(intoData, discovered, { generateId });
                return merged;
            })
            .catch(() => intoData);
    }

    loadSessionDataFromStorage(): Promise<SessionData | null> {
        // The files may have been changed by something else; rewrite them all next time.
        this._mirrorHashes.clear();
        const indexPath = this.getSessionsPath();
        const backupPath = this.getSessionsBackupPath();
        return Promise.all([
            this.readJsonIfExists(indexPath),
            this.readJsonIfExists(backupPath),
            this.getFileMtime(indexPath),
            this.getFileMtime(backupPath),
        ]).then(([mainRes, backupRes, mainMtime, backupMtime]) => {
            const mainValid = mainRes.exists && !mainRes.error && isSessionDataShape(mainRes.data);
            const backupValid = backupRes.exists && !backupRes.error && isSessionDataShape(backupRes.data);
            const mainStamp = mainValid ? getPersistStamp(mainRes.data) : 0;
            const backupStamp = backupValid ? getPersistStamp(backupRes.data) : 0;
            if (!mainValid && !backupValid) return null;

            let useBackup = false;
            if (!mainValid && backupValid) useBackup = true;
            else if (mainValid && backupValid) {
                if (backupStamp > mainStamp) useBackup = true;
                else if (backupStamp === mainStamp && (backupMtime || 0) > (mainMtime || 0)) useBackup = true;
            }

            const chosenRaw = useBackup ? backupRes.data : mainRes.data;
            const chosenStamp = useBackup ? backupStamp : mainStamp;
            const chosenMtime = useBackup ? backupMtime : mainMtime;
            const normalized = this.normalizeSessionData(chosenRaw as Partial<SessionData>) as unknown as SessionData;
            return this.scanAndMergeOrphanSessions(normalized).then((withOrphans) => {
                this.recordSessionStorageState(chosenStamp, chosenMtime || 0, withOrphans);
                return withOrphans;
            });
        });
    }

    // ========================================================================
    // Multi-file write + serialization queue + debounce
    // ========================================================================
    persistDataImmediate(): Promise<unknown> {
        const syncBeforeWrite = this.reloadExternalSessionStorageIfChanged({ mergeLocal: true });
        return syncBeforeWrite.then(() => {
            const sessionData = this.extractSessionData(this.data) as unknown as SessionData;
            let now = Date.now();
            if (typeof this._lastPersistStamp === 'number' && now <= this._lastPersistStamp) {
                now = this._lastPersistStamp + 1;
            }
            this._lastPersistStamp = now;
            (sessionData as unknown as Record<string, unknown>)._wppSavedAt = now;

            return this.writeLocalMirror(sessionData)
                .then(() => this.rotateBackupIfNeeded(sessionData))
                .then(() => this.saveSettings());
        });
    }

    /**
     * Write the local mirror: the index, plus one {id}.json per session, which
     * keeps the full session including version history. A failure is reported
     * but not thrown, so it never stops data.json (the source of truth) from
     * being saved.
     */
    private async writeLocalMirror(sessionData: SessionData): Promise<void> {
        try {
            await this.ensureDir(this.getSessionsDirPath());
            await this.writeJsonWithBackup(this.getIndexPath(), this.getSessionsBackupPath(), sessionData);
            // Recorded as soon as the index is down, or a failing session file would
            // make our own index look like somebody else's newer one.
            await this.recordSessionDataStored(sessionData);
            await this.writeIndividualSessionFiles(sessionData.sessions || {});
            this._notifiedFailures.delete('mirror');
        } catch (error) {
            this.reportWriteFailure('mirror', error);
        }
    }

    /**
     * Write the session files that changed (or are missing on disk), then remove
     * those whose id no longer exists, so a session deleted on another device
     * does not linger and get rediscovered as an orphan. One bad file does not
     * stop the others; the first error is thrown at the end.
     */
    private async writeIndividualSessionFiles(sessions: Record<string, Session>): Promise<void> {
        const adapter = this.adapter();
        const onDisk = adapter.list ? (await adapter.list(this.getSessionsDirPath())).files || [] : null;
        const present = onDisk && new Set(onDisk);
        const errors: unknown[] = [];
        const keep = new Set([this.getIndexPath(), this.getSessionsBackupPath()]);
        for (const id of Object.keys(sessions)) {
            const path = this.getSessionFilePath(id);
            keep.add(path);
            const json = JSON.stringify(sessions[id]);
            const hash = hashString(json);
            if (this._mirrorHashes.get(id) === hash && (!present || present.has(path))) continue;
            try {
                await adapter.write!(path, json);
                this._mirrorHashes.set(id, hash);
            } catch (error) {
                this._mirrorHashes.delete(id);
                errors.push(error);
            }
        }
        for (const path of onDisk || []) {
            if (/\.json$/i.test(path) && !keep.has(path)) await this.removeIfExists(path);
        }
        for (const id of Array.from(this._mirrorHashes.keys())) if (!sessions[id]) this._mirrorHashes.delete(id);
        if (errors.length > 0) throw errors[0];
    }

    /** Serialize all writes through a promise queue so they never interleave. */
    persistData(): Promise<unknown> {
        if (!this._persistQueue) this._persistQueue = Promise.resolve();
        const next = this._persistQueue.catch(() => undefined).then(() => this.persistDataImmediate());
        this._persistQueue = next;
        return next;
    }

    /** Resolves once every queued write, including ones queued meanwhile, is done. */
    async flushPendingPersistence(): Promise<void> {
        let seen: Promise<unknown> | null = null;
        while (this._persistQueue && this._persistQueue !== seen) {
            seen = this._persistQueue;
            await seen.catch(() => undefined);
        }
    }

    // ========================================================================
    // Backups / rotation / reset
    // ========================================================================
    getBackupPlatformLabel(): string {
        const p = this.platform || {};
        if (p.isAndroidApp) return 'Android';
        if (p.isIosApp) return 'iOS';
        if (p.isMacOS) return 'macOS';
        if (p.isWin) return 'Windows';
        if (p.isLinux) return 'Linux';
        if (p.isMobileApp || p.isMobile) return 'Mobile';
        if (p.isDesktopApp || p.isDesktop) return 'Desktop';
        return '';
    }

    prepareRotationBackupData(sessionData: object): Record<string, unknown> {
        const backupData: Record<string, unknown> = { ...sessionData };
        const platform = this.getBackupPlatformLabel();
        if (platform) backupData._wppBackupPlatform = platform;
        return backupData;
    }

    /**
     * Once an hour, add a backup generation. The new one is written before the
     * older ones shift, so retrying after a failure cannot push them out.
     */
    async rotateBackupIfNeeded(sessionData: object): Promise<void> {
        const now = Date.now();
        if (now - (this._lastRotationBackupAt || 0) < BACKUP_ROTATION_INTERVAL) return;
        const adapter = this.adapter();
        const readIfExists = async (path: string): Promise<string | null> =>
            (await adapter.exists(path)) ? adapter.read!(path) : null;
        try {
            await this.ensureDir(this.getBackupsDirPath());
            const first = await readIfExists(this.getRotationBackupPath(1));
            const second = await readIfExists(this.getRotationBackupPath(2));
            await this.writeJson(this.getRotationBackupPath(1), this.prepareRotationBackupData(sessionData));
            if (second !== null) await adapter.write!(this.getRotationBackupPath(3), second);
            if (first !== null) await adapter.write!(this.getRotationBackupPath(2), first);
            this._lastRotationBackupAt = now;
            this._notifiedFailures.delete('backup');
        } catch (error) {
            this.reportWriteFailure('backup', error);
        }
    }

    getRotationBackupInfo(): Promise<
        { generation: number; savedAt: number; sessionCount: number; backupPlatform: string }[]
    > {
        const readGeneration = (n: number) =>
            this.readJsonIfExists(this.getRotationBackupPath(n))
                .then((res) => {
                    if (!res.exists || !res.data) return null;
                    const data = res.data as Record<string, unknown>;
                    const stamp = getPersistStamp(data);
                    const sessions = data.sessions;
                    const count = sessions && typeof sessions === 'object' ? Object.keys(sessions).length : 0;
                    const platform = typeof data._wppBackupPlatform === 'string' ? data._wppBackupPlatform : '';
                    return { generation: n, savedAt: stamp, sessionCount: count, backupPlatform: platform };
                })
                .catch(() => null);
        return Promise.all([readGeneration(1), readGeneration(2), readGeneration(3)]).then((items) =>
            items.filter((i): i is { generation: number; savedAt: number; sessionCount: number; backupPlatform: string } => !!i),
        );
    }

    clearBackupFiles(): Promise<boolean> {
        return Promise.all(this.getBackupFilePaths().map((path) => this.removeIfExists(path))).then(() => {
            this._lastRotationBackupAt = 0;
            return true;
        });
    }

    clearBackupsAndVersionHistory(): Promise<boolean> {
        const changed = this.clearVersionHistoryEntries();
        const save = changed ? this.persistData() : Promise.resolve(undefined);
        return save.then(() => this.clearBackupFiles());
    }

    applyDefaultSettingsToCurrentScope(): void {
        const defaults = this.getDefaultSettingsData();
        for (const key of SETTINGS_KEYS) {
            this.data[key] = defaults[key];
        }
        i18n.resolveLocale((this.data.language as string) || 'auto');
    }

    resetSettingsToDefault(): Promise<unknown> {
        this.applyDefaultSettingsToCurrentScope();
        return this.persistData();
    }

    resetSessionsAndSettingsToDefault(): Promise<boolean> {
        this.applyDefaultSettingsToCurrentScope();
        return this.resetSessionsToDefault().then(() => this.clearBackupFiles());
    }

    // ========================================================================
    // data.json: the synced source of truth
    // ========================================================================
    /**
     * The complete object written to data.json: every setting plus the session
     * payload minus version history. This is the only file Obsidian Sync will
     * carry out of a plugin folder, so everything that must reach the other
     * device has to be in here.
     */
    buildDataJsonPayload(): Record<string, unknown> {
        const sessionPayload = buildSyncedSessionPayload(this.data || ({} as SessionData));
        this._dataJsonSessionJson = JSON.stringify(sessionPayload);
        return Object.assign({}, this.extractSettingsData(this.data), sessionPayload, {
            _wppSavedAt: this._lastPersistStamp || Date.now(),
        });
    }

    /**
     * Assemble the in-memory state at load time.
     *
     * `savedData` is data.json. When it carries sessions it wins outright — it
     * is the copy Sync keeps current across devices. Version history never
     * travels with it, so it is grafted back on from the local mirror. Only when
     * data.json has no sessions (a pre-1.0.15 install, or a fresh vault) does the
     * local multi-file store act as the source, which also performs the one-time
     * migration: the next persist writes those sessions into data.json.
     */
    buildInitialData(savedData: Partial<SessionData> | undefined): Promise<SessionData> {
        const settings = this.extractSettingsData(savedData);
        return this.loadSessionDataFromStorage().then((localStore) => {
            let sessionPart: Record<string, unknown>;
            if (hasNonEmptySessions(savedData)) {
                const synced = this.extractSessionData(savedData);
                reattachSessionHistory(synced.sessions, collectSessionHistory(localStore || undefined));
                sessionPart = synced as unknown as Record<string, unknown>;
                this._dataJsonSessionJson = JSON.stringify(buildSyncedSessionPayload(synced as Partial<SessionData>));
            } else {
                sessionPart = (localStore || {}) as unknown as Record<string, unknown>;
                this._dataJsonSessionJson = '';
            }
            return Object.assign({}, DEFAULT_DATA, sessionPart, settings) as SessionData;
        });
    }

    /**
     * Absorb a data.json that changed underneath us — Obsidian Sync rewrites the
     * file in place while the plugin is running, and without this the next save
     * would simply overwrite the incoming copy.
     *
     * Returns true when the incoming payload differed and was merged in.
     */
    applyExternalDataJson(savedData: Partial<SessionData> | undefined): boolean {
        if (!savedData || !isSessionDataShape(savedData) || !hasNonEmptySessions(savedData)) return false;
        const incomingJson = JSON.stringify(buildSyncedSessionPayload(savedData));
        if (incomingJson === this._dataJsonSessionJson) return false;

        // Settings are last-writer-wins: the file on disk is the newer copy.
        const settings = this.extractSettingsData(savedData);
        for (const key of Object.keys(settings)) {
            this.data[key] = settings[key];
        }
        i18n.resolveLocale((this.data.language as string) || 'auto');

        const localHistory = collectSessionHistory(this.data);
        const merged = this.mergeExternalSessionDataForWrite(savedData);
        reattachSessionHistory(merged.sessions, localHistory);
        this.applySessionDataFromStorage(merged as Partial<SessionData>);
        this._dataJsonSessionJson = JSON.stringify(buildSyncedSessionPayload(this.data));
        return true;
    }

    /** True if imported data contains at least one session (used on load). */
    static hasSessions(data: unknown): boolean {
        return hasNonEmptySessions(data);
    }
}
