// Plugin shell for workspace-mgr. This is the only layer that touches Obsidian
// directly: it composes the pure core services (SessionService, PersistenceService,
// FrontmatterController), the LayoutAdapter (isolating workspace layout internals),
// the status bar, commands, and the settings tab, then injects real Obsidian behavior
// into the core's required dependencies. No prototype patching — strict composition.
import { Menu, Notice, Platform, Plugin, type EventRef } from 'obsidian';
import * as i18n from './i18n';
import { NO_SWITCH_OVERLAY, SessionService, type SessionServiceDeps } from './core/session-service';
import { PersistenceService, type PersistenceDeps } from './core/persistence-service';
import { FrontmatterController, type FrontmatterDeps } from './frontmatter';
import {
    statusNameColorValue,
    STATUS_NAME_COLOR_VAR,
    unsavedHighlightColorValue,
    UNSAVED_COLOR_VAR,
    menuBarNameColorValue,
} from './core/css';
import { parseSettingsFile } from './core/settings-file';
import { createLayoutAdapter, type LayoutAdapter } from './adapter/layout-adapter';
import { createMenuBarAdapter, type MenuBarAdapter } from './adapter/menubar-adapter';
import { createWindowAdapter, type WindowAdapter } from './adapter/window-adapter';
import { pickImportFile, saveExportFile } from './adapter/file-adapter';
import { createRibbonAdapter } from './adapter/ribbon-adapter';
import { RibbonLockController } from './ribbon-lock-controller';
import { renderStatusBar } from './session-statusbar';
import { setupStatusBar } from './statusbar-controller';
import { WorkspaceMgrSettingTab, type SettingsHost } from './settings-tab';
import {
    RenameModal,
    UnsavedSwitchModal,
    ConfirmModal,
    SessionManagerModal,
    ImportExportModal,
    ImportModeModal,
    type ImportExportOptions,
} from './modals';
import { renameSessionWithPrompt, deleteSessionWithPrompt } from './session-list-actions';
import { addGroupedSessionItems, openWorkspaceMenu } from './workspace-menu';
import type { Group, Layout, Session, SessionData } from './core/types';

/** Layout events come in bursts; the status bar re-renders at most this often. */
const STATUS_BAR_UPDATE_DELAY_MS = 100;

export default class WorkspaceMgrPlugin extends Plugin implements SettingsHost {
    data!: SessionData;
    session!: SessionService;
    persistence!: PersistenceService;
    frontmatterCtl!: FrontmatterController;
    layoutAdapter!: LayoutAdapter;
    menuBarAdapter: MenuBarAdapter | null = null;
    /** Main-window access for pinned window sizes; null on mobile or without Electron. */
    windowAdapter: WindowAdapter | null = null;
    /** Applies the ribbon lock; null on phones or if the ribbon internals are missing. */
    ribbonLockCtl: RibbonLockController | null = null;
    private menuBarRecheckTimers: number[] = [];
    private statusBarTimer: number | null = null;
    private unloaded = false;
    statusBarEl?: HTMLElement;

    // Status-bar scroll state (consumed by statusbar-controller).
    statusBarScrollDelta = 0;
    statusBarScrollEventAt = 0;
    statusBarScrollSwitchAt = 0;

    get isSwitchingSession(): boolean {
        return this.session.isSwitchingSession;
    }

    async onload(): Promise<void> {
        this.layoutAdapter = createLayoutAdapter(this.app);
        this.session = new SessionService(this.sessionDeps());
        this.persistence = new PersistenceService(this.persistenceDeps());
        this.frontmatterCtl = new FrontmatterController(this.frontmatterDeps());

        this.persistence.app = this.app as never;
        this.persistence.manifest = { id: this.manifest.id, dir: this.manifest.dir || '' };
        this.persistence.platform = Platform;

        // Load: data.json is the source of truth for both settings and sessions —
        // it is the only file Obsidian Sync carries out of a plugin folder. The
        // multi-file store under sessions/ supplies version history (never synced)
        // and acts as the source on a pre-1.0.15 install that has yet to migrate.
        const savedData = ((await this.loadData()) || {}) as Partial<SessionData>;
        this.data = await this.persistence.buildInitialData(savedData);

        this.session.app = this.app as never;
        this.session.data = this.data;
        this.persistence.data = this.data;
        this.frontmatterCtl.app = this.app as never;
        this.frontmatterCtl.data = this.data;

        // Both features hide themselves (menu items, commands, settings) when
        // their adapter is unavailable, so mobile simply never sees them.
        if (Platform.isDesktopApp) this.windowAdapter = createWindowAdapter();
        if (!Platform.isPhone) {
            const ribbonAdapter = createRibbonAdapter(this.app);
            if (ribbonAdapter) {
                this.ribbonLockCtl = new RibbonLockController(this.session, ribbonAdapter, (m, t) => {
                    new Notice(m, t);
                });
            }
        }

        i18n.resolveLocale((this.data.language as string) || 'auto');

        setupStatusBar(this as never);
        this.applyStatusNameColor();
        this.applyUnsavedHighlightColor();
        this.registerEvent(
            this.app.workspace.on('css-change', () => {
                this.applyStatusNameColor();
                this.applyUnsavedHighlightColor();
                // The menu-bar text is a pre-rendered image, so a light/dark
                // switch has to redraw it — unlike the DOM, it cannot re-read a
                // CSS variable on its own.
                this.updateMacMenuBar();
            }),
        );
        this.registerEvent(
            this.app.workspace.on('layout-change', () => {
                this.session.noteStartupLayoutChange();
                this.ribbonLockCtl?.noteLayoutChange();
                this.scheduleStatusBarUpdate();
            }),
        );
        this.registerEvent(
            this.app.workspace.on('active-leaf-change', () => {
                if (this.isSwitchingSession) return;
                this.scheduleStatusBarUpdate();
            }),
        );
        // Let queued writes finish when Obsidian quits.
        this.registerEvent(
            this.app.workspace.on('quit', (tasks) => {
                tasks.addPromise(this.persistence.flushPendingPersistence());
            }),
        );
        // Obsidian's own main process re-applies a per-window native application menu on every
        // window focus event on macOS (unconditionally, ahead of any plugin code), which wipes out
        // our injected menu-bar item. Re-inject right after each focus so it survives.
        this.registerDomEvent(window, 'focus', () => {
            this.refreshMacMenuBar();
        });
        // Backstop for resets that follow no event of ours (Obsidian rebuilds its
        // menu from internal editor state too). Only reaches Electron when the
        // feature is on, and is a no-op once the item is already correct.
        this.registerInterval(
            window.setInterval(() => {
                if (this.data.macMenuBarEnabled) this.updateMacMenuBar();
            }, 2000),
        );

        this.session.syncSessionCommands();
        this.registerCommands();

        this.addRibbonIcon('panels-top-left', i18n.L.ribbonTooltip, (evt) => {
            openWorkspaceMenu(this as never, evt);
        });

        this.addSettingTab(new WorkspaceMgrSettingTab(this.app, this));

        this.session.startStartupSettleWindow();
        this.app.workspace.onLayoutReady(() => {
            if (this.unloaded) return;
            this.session.ensureDefaultSession();
            // Only now are the restored tabs known, so they don't count as opened notes.
            this.frontmatterCtl.registerFrontmatterListeners();
            this.ribbonLockCtl?.start();
            void this.session.scheduleStartupFlush();
            if (this.session.isVersionHistoryEnabled()) this.session.startHistorySnapshotTimer();
        });
    }

    /**
     * Obsidian calls this when data.json changes on disk while we are running —
     * which is exactly what Obsidian Sync does when the other machine pushes a
     * change. Without it the incoming copy would survive only until our next
     * save overwrote it.
     */
    async onExternalSettingsChange(): Promise<void> {
        const savedData = ((await this.loadData()) || {}) as Partial<SessionData>;
        if (!this.persistence.applyExternalDataJson(savedData)) return;
        this.applyStatusNameColor();
        this.applyUnsavedHighlightColor();
        this.ribbonLockCtl?.noteExternalChange();
        this.updateStatusBar();
        void this.persistence.persistData();
    }

    onunload(): void {
        this.unloaded = true;
        // Undefined when the plugin is disabled before onload got that far.
        this.session?.dispose();
        // Obsidian does not wait for this; queued writes finish on their own.
        void this.persistence?.flushPendingPersistence();
        this.ribbonLockCtl?.stop();
        if (this.statusBarTimer !== null) window.clearTimeout(this.statusBarTimer);
        this.statusBarTimer = null;
        for (const timer of this.menuBarRecheckTimers) window.clearTimeout(timer);
        this.menuBarRecheckTimers = [];
        if (this.menuBarAdapter) {
            this.menuBarAdapter.destroy();
            this.menuBarAdapter = null;
        }
    }

    // ------------------------------------------------------------------
    // Wiring: what the core services need from Obsidian and each other
    // ------------------------------------------------------------------
    // Each dependency object is checked against a required interface, so a
    // missing collaborator fails to compile.
    private sessionDeps(): SessionServiceDeps {
        return {
            ...NO_SWITCH_OVERLAY,
            persistData: () => this.persistence.persistData(),
            updateStatusBar: () => this.updateStatusBar(),
            addCommand: (cmd) => this.addCommand(cmd as never),
            removeCommand: (id) => (this as unknown as { removeCommand(id: string): void }).removeCommand(id),
            notify: (m) => {
                new Notice(m);
            },
            showTimedNotice: (m, durationMs) => new Notice(m, durationMs),
            // Confine layout internals to the adapter. While the ribbon is locked,
            // every layout read (so every save) and every layout load carries the
            // pinned ribbon instead of whatever snapshot it held.
            getCurrentWorkspaceLayout: () => this.stampLockedRibbon(this.layoutAdapter.getLayout()),
            changeWorkspaceLayout: (layout) => this.layoutAdapter.changeLayout(this.stampLockedRibbon(layout as Layout)),
            onLayoutApplied: () => this.frontmatterCtl.markCurrentFrontmatterFilesLoaded(),
            restoreWindowBounds: (bounds) => this.windowAdapter?.applyBounds(bounds, this.session.getWindowRestoreMode()),
            hasBlockingSwitchUi: () => !!document.querySelector('.wsmgr-confirm-buttons'),
            promptSessionName: ({ onSubmit, ...options }) => new RenameModal(this.app, '', onSubmit, options).open(),
            openUnsavedSwitchModal: (message, onSave, onDiscard, onCancel) =>
                new UnsavedSwitchModal(this.app, message, onSave, onDiscard, onCancel).open(),
        };
    }

    private persistenceDeps(): PersistenceDeps {
        return {
            syncSessionOrder: () => this.session.syncSessionOrder(),
            normalizeGroupFeatureState: () => this.session.normalizeGroupFeatureState(),
            updateStatusBar: () => this.updateStatusBar(),
            syncSessionCommands: () => this.session.syncSessionCommands(),
            clearVersionHistoryEntries: () => this.session.clearVersionHistoryEntries(),
            resetSessionsToDefault: () => this.session.resetSessionsToDefault(),
            notify: (m) => {
                new Notice(m);
            },
            saveSettings: () => this.saveData(this.persistence.buildDataJsonPayload()),
        };
    }

    private frontmatterDeps(): FrontmatterDeps {
        const session = this.session;
        return {
            registerEvent: (ref) => this.registerEvent(ref as EventRef),
            get isSwitchingSession() {
                return session.isSwitchingSession;
            },
            getStartupSettleRemainingMs: () => session.getStartupSettleRemainingMs(),
            saveCurrentLayoutAsSessionName: (name, options) => session.saveCurrentLayoutAsSessionName(name, options),
            isGroupFeatureEnabled: () => session.isGroupFeatureEnabled(),
            setActiveGroup: (groupId) => session.setActiveGroup(groupId),
            switchSession: (sessionId) => session.switchSession(sessionId),
        };
    }

    // ------------------------------------------------------------------
    // Status bar
    // ------------------------------------------------------------------
    /**
     * Coalesce the re-renders of a burst of layout events; each one may compare
     * the whole live layout with the saved one. The menu-bar item is re-asserted
     * at once, as Obsidian drops it on these same events.
     */
    private scheduleStatusBarUpdate(): void {
        this.refreshMacMenuBar();
        if (this.statusBarTimer !== null) return;
        this.statusBarTimer = window.setTimeout(() => {
            this.statusBarTimer = null;
            // A switch renders the final state itself.
            if (!this.isSwitchingSession) this.updateStatusBar();
        }, STATUS_BAR_UPDATE_DELAY_MS);
    }

    updateStatusBar(): void {
        if (this.unloaded) return;
        renderStatusBar({
            statusBarEl: this.statusBarEl as never,
            getActiveSession: () => this.session.getActiveSession(),
            getActiveGroup: () => this.session.getActiveGroup(),
            shouldShowUnsavedStatusBarHighlight: () => this.session.shouldShowUnsavedStatusBarHighlight(),
        });
        this.refreshMacMenuBar();
    }

    // ------------------------------------------------------------------
    // macOS menu bar (desktop-only, opt-in; see adapter/menubar-adapter.ts)
    // ------------------------------------------------------------------

    /**
     * Re-assert the menu-bar item shortly after an event, as well as right now.
     *
     * Obsidian's main process re-applies its own cached application menu — which
     * never contains our injected item — in response to internal state changes
     * (active leaf, sidebar toggles, editor mode, even heading/selection state,
     * all funnelled through its `updateMenuItems` IPC). Those resets land
     * asynchronously AFTER the workspace events we can hook, so re-injecting
     * only on the event itself loses the race and the item silently vanishes.
     * There is no event to hook for the reset, so instead re-check a moment
     * later. `setTitle()` is a no-op when the item is already present and
     * unchanged, so the extra passes are cheap.
     */
    private refreshMacMenuBar(): void {
        this.updateMacMenuBar();
        for (const timer of this.menuBarRecheckTimers) window.clearTimeout(timer);
        this.menuBarRecheckTimers = [120, 500].map((delay) =>
            window.setTimeout(() => this.updateMacMenuBar(), delay),
        );
    }

    updateMacMenuBar(): void {
        const shouldShow = !!this.data.macMenuBarEnabled && Platform.isMacOS && Platform.isDesktopApp;
        if (!shouldShow) {
            if (this.menuBarAdapter) {
                this.menuBarAdapter.destroy();
                this.menuBarAdapter = null;
            }
            return;
        }
        // macOS has ONE application menu per process and Obsidian runs every vault
        // window in that one process, so all vaults share this menu. Only the
        // focused window may claim it — otherwise background vaults would fight
        // over the title on every re-check and the name would flip between vaults.
        if (!document.hasFocus()) return;
        if (!this.menuBarAdapter) this.menuBarAdapter = createMenuBarAdapter();
        if (!this.menuBarAdapter) return;
        const session = this.session.getActiveSession();
        const vaultName = this.app.vault.getName();
        const color = menuBarNameColorValue(
            this.data.menuBarNameColorLight as string,
            this.data.menuBarNameColorDark as string,
            this.isDarkTheme(),
        );
        this.menuBarAdapter.setTitle(session ? `${vaultName} - ${session.name}` : vaultName, color);
    }

    private isDarkTheme(): boolean {
        return document.body.classList.contains('theme-dark');
    }

    applyStatusNameColor(): void {
        const value = statusNameColorValue(
            this.data.statusBarNameColorLight as string,
            this.data.statusBarNameColorDark as string,
            this.isDarkTheme(),
        );
        document.documentElement.style.setProperty(STATUS_NAME_COLOR_VAR, value);
    }

    applyUnsavedHighlightColor(): void {
        const value = unsavedHighlightColorValue(
            this.data.unsavedHighlightColorLight as string,
            this.data.unsavedHighlightColorDark as string,
            this.isDarkTheme(),
        );
        document.documentElement.style.setProperty(UNSAVED_COLOR_VAR, value);
    }

    // ------------------------------------------------------------------
    // Commands
    // ------------------------------------------------------------------
    private registerCommands(): void {
        const L = i18n.L;
        this.addCommand({ id: 'next-session', name: L.cmdNext, callback: () => void this.session.switchRelative(1) });
        this.addCommand({ id: 'previous-session', name: L.cmdPrevious, callback: () => void this.session.switchRelative(-1) });
        this.addCommand({ id: 'save-session', name: L.cmdSaveCurrent, callback: () => void this.session.saveActiveSession() });
        this.addCommand({ id: 'save-as', name: L.cmdSaveAs, callback: () => void this.saveAsSession() });
        this.addCommand({
            id: 'save-current-layout-to-session',
            name: L.cmdSaveCurrentLayoutToSession,
            callback: () => this.openSaveCurrentLayoutMenu(),
        });
        this.addCommand({ id: 'new-empty-session', name: L.cmdNewEmpty, callback: () => void this.session.createEmptySession() });
        this.addCommand({ id: 'open-session-manager', name: L.modalTitle, callback: () => new SessionManagerModal(this.app, this as never).open() });
        this.addCommand({
            id: 'save-note-name-as-session',
            name: L.cmdSaveCurrentNoteNameAsSession,
            callback: () => void this.saveCurrentNoteNameAsSession(),
        });
        this.addCommand({ id: 'import-export', name: L.importExport, callback: () => this.openImportExport() });
        this.addCommand({ id: 'reload-session', name: L.cmdReloadCurrentWithoutSaving, callback: () => void this.session.reloadCurrentSessionWithoutSaving() });
        this.addCommand({ id: 'quick-restore-history', name: L.historyRestore, callback: () => void this.session.quickRestoreLatestHistory() });
        this.addCommand({ id: 'toggle-auto-save', name: L.cmdToggleAutoSave, callback: () => void this.session.toggleAutoSaveOnSwitch({ notify: true }) });

        if (this.windowAdapter) {
            this.addCommand({
                id: 'pin-window-size',
                name: L.cmdPinWindowSize,
                checkCallback: (checking) => {
                    const session = this.session.getActiveSession();
                    if (!session) return false;
                    if (!checking) void this.pinWindowSize(session.id);
                    return true;
                },
            });
            this.addCommand({
                id: 'clear-window-size',
                name: L.cmdClearWindowSize,
                checkCallback: (checking) => {
                    const session = this.session.getActiveSession();
                    if (!session || !session.windowBounds) return false;
                    if (!checking) void this.clearWindowSize(session.id);
                    return true;
                },
            });
        }

        if (this.ribbonLockCtl) {
            this.addCommand({
                id: 'lock-ribbon',
                name: L.cmdRibbonLock,
                checkCallback: (checking) => {
                    if (this.session.isRibbonLocked()) return false;
                    if (!checking) void this.lockRibbon();
                    return true;
                },
            });
            this.addCommand({
                id: 'update-locked-ribbon',
                name: L.cmdRibbonLockUpdate,
                checkCallback: (checking) => {
                    if (!this.session.isRibbonLocked()) return false;
                    if (!checking) void this.lockRibbon();
                    return true;
                },
            });
            this.addCommand({
                id: 'unlock-ribbon',
                name: L.cmdRibbonUnlock,
                checkCallback: (checking) => {
                    if (!this.session.isRibbonLocked()) return false;
                    if (!checking) void this.unlockRibbon();
                    return true;
                },
            });
        }
    }

    // ------------------------------------------------------------------
    // Pinned window size and ribbon lock (desktop; see the adapters)
    // ------------------------------------------------------------------
    private stampLockedRibbon(layout: Layout): Layout {
        return this.ribbonLockCtl ? this.ribbonLockCtl.stampLayout(layout) : layout;
    }

    canPinWindowSize(): boolean {
        return !!this.windowAdapter;
    }

    /** Record the main window's current bounds on `sessionId`. */
    pinWindowSize(sessionId: string): Promise<boolean> {
        const session = this.data.sessions[sessionId];
        const bounds = this.windowAdapter ? this.windowAdapter.captureBounds() : null;
        if (!session) return Promise.resolve(false);
        if (!bounds) {
            new Notice(i18n.L.windowSizeUnavailable);
            return Promise.resolve(false);
        }
        return this.session.pinWindowBounds(sessionId, bounds).then((ok) => {
            if (ok) new Notice(i18n.L.windowSizePinned(session.name, bounds.width, bounds.height));
            return ok;
        });
    }

    clearWindowSize(sessionId: string): Promise<boolean> {
        const session = this.data.sessions[sessionId];
        if (!session) return Promise.resolve(false);
        return this.session.clearWindowBounds(sessionId).then((ok) => {
            if (ok) new Notice(i18n.L.windowSizeCleared(session.name));
            return ok;
        });
    }

    canLockRibbon(): boolean {
        return !!this.ribbonLockCtl;
    }

    /** Lock the ribbon to its current layout, or re-pin it while already locked. */
    lockRibbon(): Promise<boolean> {
        if (!this.ribbonLockCtl) return Promise.resolve(false);
        const wasLocked = this.session.isRibbonLocked();
        return this.ribbonLockCtl.lockFromCurrent().then((ok) => {
            if (ok) new Notice(wasLocked ? i18n.L.ribbonLockUpdated : i18n.L.ribbonLockLocked);
            return ok;
        });
    }

    unlockRibbon(): Promise<boolean> {
        return this.session.unlockRibbon().then((ok) => {
            if (ok) new Notice(i18n.L.ribbonLockUnlocked);
            return ok;
        });
    }

    // ------------------------------------------------------------------
    // UI-orchestration methods used by the status bar / menus / modals
    // (delegate the data logic to the services).
    // ------------------------------------------------------------------
    getActiveSession(): Session | null {
        return this.session.getActiveSession();
    }
    getActiveGroup(): Group | null {
        return this.session.getActiveGroup();
    }
    getOrderedSessions(): Session[] {
        return this.session.getOrderedSessions();
    }
    getOrderedGroups(): Group[] {
        return this.session.getOrderedGroups();
    }
    getOrderedGroupTabIds(): string[] {
        return this.session.getOrderedGroupTabIds();
    }
    moveGroupInOrder(groupId: string, offset: number, visibleIds?: string[]): Promise<boolean> {
        return this.session.moveGroupInOrder(groupId, offset, visibleIds);
    }
    moveSessionInOrder(sessionId: string, offset: number, visibleIds: string[]): Promise<boolean> {
        return this.session.moveSessionInOrder(sessionId, offset, visibleIds);
    }
    getOrderedSessionsForGroup(groupId: string | null): Session[] {
        return this.session.getOrderedSessionsForGroup(groupId);
    }
    isGroupFeatureEnabled(): boolean {
        return this.session.isGroupFeatureEnabled();
    }
    createGroupValidated(name: string): Promise<string | false> {
        return this.session.createGroupValidated(name);
    }
    renameGroupValidated(groupId: string, newName: string): Promise<boolean> {
        return this.session.renameGroupValidated(groupId, newName);
    }
    deleteGroup(groupId: string): Promise<boolean> {
        return this.session.deleteGroup(groupId);
    }
    duplicateGroup(groupId: string): Promise<string | false> {
        return this.session.duplicateGroup(groupId);
    }
    setStatusBarAction(slotKey: string, actionId: string): Promise<unknown> {
        return this.session.setStatusBarAction(slotKey, actionId);
    }
    shouldShowUnsavedStatusBarHighlight(): boolean {
        return this.session.shouldShowUnsavedStatusBarHighlight();
    }
    isVersionHistoryEnabled(): boolean {
        return this.session.isVersionHistoryEnabled();
    }
    isVersionHistoryConfirmRestoreEnabled(): boolean {
        return this.session.isVersionHistoryConfirmRestoreEnabled();
    }
    isAutoSaveOnSwitchEnabled(): boolean {
        return this.session.isAutoSaveOnSwitchEnabled();
    }
    saveActiveSession(): Promise<boolean> {
        return this.session.saveActiveSession();
    }
    reloadCurrentSessionWithoutSaving(): Promise<boolean> {
        return this.session.reloadCurrentSessionWithoutSaving();
    }
    duplicateCurrentSession(): Promise<unknown> {
        return this.session.duplicateCurrentSession();
    }
    duplicateSession(sessionId: string): Promise<unknown> {
        return this.session.duplicateSession(sessionId);
    }
    createEmptySession(): Promise<unknown> {
        return this.session.createEmptySession();
    }
    toggleAutoSaveOnSwitch(options?: { notify?: boolean }): Promise<boolean> {
        return this.session.toggleAutoSaveOnSwitch(options);
    }
    setVersionHistoryEnabled(enabled: boolean): Promise<unknown> {
        return this.session.setSetting('versionHistoryEnabled', enabled);
    }
    switchRelativeFromStatusBar(offset: number): Promise<boolean> {
        return this.session.switchRelativeFromStatusBar(offset);
    }
    switchRelativeFromScroll(offset: number): Promise<boolean> {
        return this.session.switchRelativeFromScroll(offset);
    }
    switchSession(sessionId: string): Promise<boolean> {
        return this.session.switchSession(sessionId);
    }
    createSessionValidated(name: string): Promise<{ created: boolean }> {
        return this.session.createSessionValidated(name);
    }
    addSessionToGroup(sessionId: string, groupId: string): Promise<boolean> {
        return this.session.addSessionToGroup(sessionId, groupId);
    }
    removeSessionFromGroup(sessionId: string, groupId: string): Promise<boolean> {
        return this.session.removeSessionFromGroup(sessionId, groupId);
    }
    moveSessionToGroupExclusive(sessionId: string, groupId: string): Promise<boolean> {
        return this.session.moveSessionToGroupExclusive(sessionId, groupId);
    }
    renameSessionById(sessionId: string, newName: string): Promise<boolean> {
        return this.session.renameSessionById(sessionId, newName);
    }
    deleteSession(sessionId: string): Promise<boolean> {
        return this.session.deleteSession(sessionId);
    }
    restoreFromHistoryEntry(sessionId: string, entryIndex: number): Promise<boolean> {
        return this.session.restoreFromHistoryEntry(sessionId, entryIndex);
    }
    countPanesInLayout(layout: unknown): number {
        return this.session.countPanesInLayout(layout);
    }
    quickRestoreLatestHistory(): Promise<boolean> {
        return this.session.quickRestoreLatestHistory();
    }

    saveCurrentNoteNameAsSession(): Promise<unknown> {
        return this.frontmatterCtl.saveCurrentNoteNameAsSession();
    }

    // ------------------------------------------------------------------
    // Import-Export popup and its four actions
    // ------------------------------------------------------------------
    openImportExport(options?: ImportExportOptions): void {
        new ImportExportModal(this.app, this, options).open();
    }

    getAllSessions(): Session[] {
        return this.session.getOrderedSessionsUnfiltered();
    }

    /** Save one workspace (its last saved layout) to a file the user chooses. */
    async exportWorkspace(sessionId: string): Promise<void> {
        const L = i18n.L;
        const name = this.data.sessions[sessionId]?.name || '';
        const file = this.session.exportSession(sessionId);
        if (!file) {
            new Notice(L.workspaceExportEmpty(name));
            return;
        }
        await this.saveExport(file, (path) => L.workspaceExported(name, path), L.workspaceExportFailed(name));
    }

    /** Save every workspace, group and setting to a file the user chooses. */
    async exportSettings(): Promise<void> {
        const L = i18n.L;
        await this.saveExport(this.session.exportSettings(this.app.vault.getName()), L.settingsExported, L.settingsExportFailed);
    }

    private async saveExport(
        file: { fileName: string; content: string },
        savedMessage: (path: string) => string,
        failedMessage: string,
    ): Promise<void> {
        try {
            const path = await saveExportFile(this.app, file.fileName, file.content);
            if (path) new Notice(savedMessage(path));
        } catch (error) {
            console.error('[workspace-mgr] export failed', error);
            new Notice(failedMessage);
        }
    }

    /** Add a workspace from an export file the user picks; does not switch to it. */
    importWorkspace(onImported?: () => void): void {
        pickImportFile(async (file) => {
            const name = await this.session.importSession(await file.text());
            new Notice(name === null ? i18n.L.workspaceImportInvalid(file.name) : i18n.L.workspaceImported(name));
            if (name !== null) onImported?.();
        });
    }

    /** Merge in, or replace everything with, a settings file the user picks. */
    importSettings(onImported?: () => void): void {
        pickImportFile(async (file) => {
            const imported = parseSettingsFile(await file.text());
            if (!imported) {
                new Notice(i18n.L.settingsImportInvalid(file.name));
                return;
            }
            const merge = async (): Promise<void> => {
                new Notice(i18n.L.settingsMerged(await this.session.mergeSettings(imported)));
                onImported?.();
            };
            const replace = async (): Promise<void> => {
                if (!(await this.session.replaceWithSettings(imported))) return;
                this.applyStatusNameColor();
                this.applyUnsavedHighlightColor();
                this.ribbonLockCtl?.noteExternalChange();
                this.updateStatusBar();
                new Notice(i18n.L.settingsReplaced(imported.sessionOrder.length));
                onImported?.();
            };
            new ImportModeModal(this.app, file.name, imported.sessionOrder.length, () => void merge(), () => void replace()).open();
        });
    }

    /** Rename the active session via a prompt modal. */
    renameCurrentSession(): void {
        const session = this.session.getActiveSession();
        if (!session) {
            new Notice(i18n.L.noSession);
            return;
        }
        renameSessionWithPrompt({ app: this.app, plugin: this as never, session });
    }

    /** Save the current layout under a new name via a prompt modal. */
    saveAsSession(): Promise<boolean> {
        return new Promise((resolve) => {
            new RenameModal(
                this.app,
                '',
                (name) => {
                    void this.session.saveCurrentLayoutAsSessionName(name).then((r) => resolve(!!r.saved));
                },
                {
                    title: i18n.L.nameSessionTitle,
                    placeholder: i18n.L.nameSessionPlaceholder,
                    buttonText: i18n.L.saveInline,
                    emptyNotice: i18n.L.emptyName,
                    onCancel: () => resolve(false),
                },
            ).open();
        });
    }

    /**
     * Open a picker of every non-active session, grouped like the workspace menu;
     * picking one overwrites it with the current layout and makes it the active
     * session, so the status bar names it.
     */
    openSaveCurrentLayoutMenu(event?: unknown): void {
        const menu = new Menu();
        const count = addGroupedSessionItems(menu, this as never, {
            excludeId: this.data.activeSessionId,
            icon: 'save',
            onPick: (session) => this.confirmOverwriteSessionWithCurrentLayout(session.id, { activate: true }),
        });
        if (count === 0) menu.addItem((item) => item.setTitle(i18n.L.ribbonNoOtherWorkspaces).setDisabled(true));
        const evt = event as MouseEvent | undefined;
        if (evt && typeof evt.clientX === 'number') menu.showAtMouseEvent(evt);
        else menu.showAtPosition({ x: 0, y: 0 });
    }

    /** Confirm overwriting a session with the current layout. */
    confirmOverwriteSessionWithCurrentLayout(
        sessionId: string,
        options?: { onSaved?: (s: Session) => void; activate?: boolean },
    ): boolean {
        const session = this.data.sessions[sessionId];
        if (!session) return false;
        new ConfirmModal(
            this.app,
            i18n.L.confirmOverwriteSessionWithCurrentLayout(session.name),
            () => {
                const activate = !!(options && options.activate);
                void this.session.overwriteSessionWithCurrentLayout(sessionId, { activate }).then((saved) => {
                    if (saved && options && options.onSaved) options.onSaved(session);
                });
            },
            { confirmText: i18n.L.saveInline, confirmClass: 'mod-cta' },
        ).open();
        return true;
    }

    /** Delete the active session via a prompt modal. */
    deleteCurrentSession(): void {
        const session = this.session.getActiveSession();
        if (!session) {
            new Notice(i18n.L.noSession);
            return;
        }
        void deleteSessionWithPrompt({ app: this.app, plugin: this as never, session, isActive: true, forceConfirm: true });
    }
}
