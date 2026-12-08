// SessionService: the pure decision core for workspace-mgr. It imports NO
// `obsidian` module (only i18n data and pure helpers), so it is unit-testable
// headless; everything it needs from Obsidian is injected (session-deps.ts).
// This file holds saving, switching, startup and the switch commands; the rest
// lives in the layers under ./session (see session-core.ts).
import * as i18n from '../i18n';
import { generateId } from './utils';
import { normalizeWindowBounds } from './window-bounds';
import { SessionTransfer } from './session/session-transfer';
import type { Layout, Session, SessionData } from './types';

export { NO_SWITCH_OVERLAY, type SessionServiceDeps } from './session/session-deps';

const SESSION_SWITCH_NOTICE_DURATION_MS = 1200;

const STARTUP_SETTLE_MS = 1200;
const STARTUP_LAYOUT_CHANGE_SETTLE_MS = 400;
const STARTUP_SETTLE_MAX_MS = 5000;

export interface SwitchOptions {
    silent?: boolean;
    switchNoticeMode?: 'replace' | string;
    switchNoticeDurationMs?: number;
    skipUnsavedWarning?: boolean;
    touchModified?: boolean;
    [key: string]: unknown;
}

export interface SaveResult {
    saved: boolean;
    created: boolean;
    overwritten: boolean;
    changed?: boolean;
    sessionId: string | null;
    name: string;
}

interface SwitchRequest {
    targetId: string;
    options: SwitchOptions;
    resolve: (ok: boolean) => void;
}

interface RelativeSwitchContext {
    ordered: Session[];
    currentIndex: number;
    targetIndex: number;
    isEmpty: boolean;
}

function findSessionByName(data: SessionData, name: string): Session | null {
    const sessions = (data && data.sessions) || {};
    for (const key of Object.keys(sessions)) {
        if (sessions[key] && sessions[key].name === name) return sessions[key];
    }
    return null;
}

export class SessionService extends SessionTransfer {
    /** Identifies the latest switch; an older chain that settles late is ignored. */
    private switchToken = 0;
    private disposed = false;
    /** Switches waiting for the startup settle window to end. */
    private deferredSwitches = new Map<ReturnType<typeof setTimeout>, (ok: boolean) => void>();
    pendingSwitchRequest: SwitchRequest | null = null;
    startupSettleStartedAt = 0;
    startupSettleUntil = 0;
    startupSettleTimer: ReturnType<typeof setTimeout> | null = null;
    startupFlushTimer: ReturnType<typeof setTimeout> | null = null;
    switchOverlayEl: unknown = null;
    sessionSwitchNotice: { hide(): void } | null = null;
    // Public so the shell and tests can inspect the currently registered dynamic
    // switch-command ids (mirrors the reference plugin's field of the same name).
    _dynamicSessionCommandIds: string[] = [];

    isWarnOnUnsavedSwitchEnabled(): boolean {
        return this.data.warnOnUnsavedSwitch !== false;
    }

    isUnsavedStatusBarHighlightEnabled(): boolean {
        return this.data.highlightUnsavedSessionChanges !== false;
    }

    isActiveSessionDirty(): boolean {
        const session = this.getActiveSession();
        if (!session) return false;
        let currentLayout: Layout;
        try {
            currentLayout = this.getCurrentWorkspaceLayout();
        } catch {
            return false;
        }
        return !this.layoutsEqualStructural(session.layout, currentLayout);
    }

    shouldShowUnsavedStatusBarHighlight(): boolean {
        return (
            this.isUnsavedStatusBarHighlightEnabled() &&
            !this.isAutoSaveOnSwitchEnabled() &&
            this.isActiveSessionDirty()
        );
    }

    setAutoSaveOnSwitch(enabled: boolean, options?: { notify?: boolean }): Promise<boolean> {
        const L = i18n.L;
        const opts = options || {};
        this.data.autoSaveOnSwitch = !!enabled;
        const isOn = this.isAutoSaveOnSwitchEnabled();
        if (isOn) this.startHistorySnapshotTimer();
        else this.stopHistorySnapshotTimer();
        this.updateStatusBar();
        return this.persistData().then(() => {
            if (opts.notify) this.notify(isOn ? L.autoSaveEnabled : L.autoSaveDisabled);
            return isOn;
        });
    }

    toggleAutoSaveOnSwitch(options?: { notify?: boolean }): Promise<boolean> {
        return this.setAutoSaveOnSwitch(!this.isAutoSaveOnSwitchEnabled(), options || {});
    }

    /** `beforeSwitch` is the switch flow's own save, made while it holds the lock. */
    saveActiveSession(options?: { silent?: boolean; touchModified?: boolean; beforeSwitch?: boolean }): Promise<boolean> {
        const L = i18n.L;
        const opts = options || {};
        if (!opts.beforeSwitch && this.refuseWhileLayoutInFlux(opts.silent)) return Promise.resolve(false);
        const session = this.getActiveSession();
        if (!session) {
            if (!opts.silent) this.notify(L.noSession);
            return Promise.resolve(false);
        }

        if (!opts.silent && session.isDefault && session.name === this.getDefaultSessionName()) {
            const doSave = async (name: string): Promise<boolean> => {
                // Looked up again: a Sync merge may have replaced it while the prompt was open.
                const live = this.data.sessions[session.id];
                if (!live || this.refuseWhileLayoutInFlux()) return false;
                live.name = name;
                this.pushLayoutToHistory(live);
                live.layout = this.getCurrentWorkspaceLayout();
                live.modified = Date.now();
                this.updateStatusBar();
                this.syncSessionCommands();
                await this.persistData();
                this.notify(L.savedSession(name));
                return true;
            };
            return new Promise((resolve) => {
                this.promptSessionName({
                    title: L.nameSessionTitle,
                    placeholder: L.nameSessionPlaceholder,
                    buttonText: L.saveInline,
                    skipButtonText: L.saveWithoutNaming,
                    onSubmit: (newName) => resolve(doSave(newName)),
                    onSkip: () => resolve(doSave(session.name)),
                    onCancel: () => resolve(false),
                });
            });
        }

        const currentLayout = this.getCurrentWorkspaceLayout();
        const changed = !this.layoutsEqualStructural(session.layout, currentLayout);
        this.pushLayoutToHistory(session);
        session.layout = currentLayout;
        if (changed || opts.touchModified) session.modified = Date.now();
        this.updateStatusBar();
        const name = session.name;
        return this.persistData().then(() => {
            if (!opts.silent) this.notify(changed ? L.savedSession(name) : L.noChanges);
            return changed;
        });
    }

    /**
     * Overwrite a session with the current layout. With `activate`, the target
     * also becomes the active session: the window now shows exactly its layout,
     * so the status bar should name it rather than the session we came from
     * (whose own saved layout is left untouched).
     */
    overwriteSessionWithCurrentLayout(
        sessionId: string,
        options?: { silent?: boolean; touchModified?: boolean; activate?: boolean },
    ): Promise<boolean> {
        const L = i18n.L;
        const opts = options || {};
        const session = this.data.sessions[sessionId];
        if (!session) {
            if (!opts.silent) this.notify(L.noSession);
            return Promise.resolve(false);
        }
        if (this.refuseWhileLayoutInFlux(opts.silent)) return Promise.resolve(false);
        const currentLayout = this.getCurrentWorkspaceLayout();
        const changed = !this.layoutsEqualStructural(session.layout, currentLayout);
        this.pushLayoutToHistory(session);
        session.layout = currentLayout;
        if (changed || opts.touchModified) session.modified = Date.now();
        if (opts.activate) this.data.activeSessionId = sessionId;
        this.updateStatusBar();
        return this.persistData().then(() => {
            if (!opts.silent) {
                this.notify(changed ? L.savedCurrentLayoutToSession(session.name) : L.noChanges);
            }
            return changed;
        });
    }

    saveCurrentLayoutAsSessionName(name: string, options?: { silent?: boolean }): Promise<SaveResult> {
        const L = i18n.L;
        const opts = options || {};
        const sessionName = typeof name === 'string' ? name.trim() : '';
        if (!sessionName) {
            if (!opts.silent) this.notify(L.emptyName);
            return Promise.resolve({ saved: false, created: false, overwritten: false, sessionId: null, name: sessionName });
        }
        if (this.refuseWhileLayoutInFlux(opts.silent)) {
            return Promise.resolve({ saved: false, created: false, overwritten: false, sessionId: null, name: sessionName });
        }

        const previousActiveId = this.data.activeSessionId || null;
        if (this.isAutoSaveOnSwitchEnabled()) this.captureActiveSessionLayoutIfAutoSave();

        const currentLayout = this.getCurrentWorkspaceLayout();
        const existing = findSessionByName(this.data, sessionName);
        let session: Session;
        let created = false;
        let overwritten = false;
        let changed = true;

        if (existing) {
            session = existing;
            changed = !this.layoutsEqualStructural(session.layout, currentLayout);
            if (!(this.isAutoSaveOnSwitchEnabled() && session.id === previousActiveId)) {
                this.pushLayoutToHistory(session);
            }
            session.layout = currentLayout;
            session.modified = Date.now();
            this.data.activeSessionId = session.id;
            const preferredGroupId = this.chooseSessionGroupForView(session.id);
            if (typeof preferredGroupId !== 'undefined') this.data.activeGroupId = preferredGroupId;
            overwritten = true;
        } else {
            const id = generateId();
            session = this.createSessionRecord(id, sessionName, currentLayout);
            this.insertSessionAndActivate(session);
            created = true;
        }

        this.updateStatusBar();
        this.syncSessionCommands();
        return this.persistData().then(() => {
            if (!opts.silent) this.notify(L.savedAs(sessionName));
            return { saved: true, created, overwritten, changed, sessionId: session.id, name: sessionName };
        });
    }

    async reloadCurrentSessionWithoutSaving(options?: { silent?: boolean }): Promise<boolean> {
        const L = i18n.L;
        const opts = options || {};
        const session = this.getActiveSession();
        if (!session) {
            if (!opts.silent) this.notify(L.noSession);
            return false;
        }
        if (this.refuseWhileLayoutInFlux(opts.silent)) return false;
        const name = session.name;
        try {
            await this.applyWorkspaceLayout(session.layout);
        } catch (error) {
            this.reportLayoutFailure(name, error);
            return false;
        }
        if (!opts.silent) this.notify(L.reloadedSession(name));
        return true;
    }

    clearSessionSwitchNotice(): void {
        if (!this.sessionSwitchNotice) return;
        this.sessionSwitchNotice.hide();
        this.sessionSwitchNotice = null;
    }

    showSessionSwitchNotice(sessionName: string, options?: { durationMs?: number }): void {
        const opts = options || {};
        const durationMs =
            typeof opts.durationMs === 'number' ? opts.durationMs : SESSION_SWITCH_NOTICE_DURATION_MS;
        this.clearSessionSwitchNotice();
        this.sessionSwitchNotice = this.showTimedNotice(i18n.L.loaded(sessionName), durationMs);
    }

    getRelativeSwitchContext(offset: number): RelativeSwitchContext | null {
        const ordered = this.getOrderedSessions();
        if (ordered.length === 0) {
            return { ordered, currentIndex: -1, targetIndex: 0, isEmpty: true };
        }
        const currentIndex = this.findActiveSessionIndex(ordered);
        if (currentIndex === -1) return null;
        return {
            ordered,
            currentIndex,
            targetIndex: (currentIndex + offset + ordered.length) % ordered.length,
            isEmpty: false,
        };
    }

    switchSessionAtOrderedIndex(
        ordered: Session[],
        index: number,
        options?: {
            overlayMode?: 'preview' | 'feedback' | 'none';
            viewGroupId?: string | null;
            overlayOptions?: unknown;
            silent?: boolean;
            noticeMode?: 'replace' | string;
            switchNoticeDurationMs?: number;
        },
    ): Promise<boolean> {
        const opts = options || {};
        if (!ordered || index < 0 || index >= ordered.length) return Promise.resolve(false);

        if (opts.overlayMode === 'preview') {
            this.showSwitchPreviewOverlay(ordered, index, opts.viewGroupId);
        } else if (opts.overlayMode === 'feedback') {
            this.showSwitchFeedbackOverlay(ordered, index, opts.viewGroupId, opts.overlayOptions);
        }

        if (!ordered[index]) return Promise.resolve(false);

        if (ordered[index].id === this.data.activeSessionId) {
            if (opts.noticeMode === 'replace') {
                this.showSessionSwitchNotice(ordered[index].name, { durationMs: opts.switchNoticeDurationMs });
            }
            return Promise.resolve(false);
        }

        return this.switchSession(ordered[index].id, {
            silent: opts.silent !== false,
            switchNoticeMode: opts.noticeMode,
            switchNoticeDurationMs: opts.switchNoticeDurationMs,
        });
    }

    switchToIndex(index: number): Promise<boolean> {
        const ordered = this.getOrderedSessions();
        return this.switchSessionAtOrderedIndex(ordered, index, { overlayMode: 'feedback', silent: true });
    }

    switchSessionByIdFromCommand(sessionId: string): Promise<boolean> {
        const ordered = this.getOrderedSessions();
        const index = this.findSessionIndex(ordered, sessionId);
        return this.switchSessionAtOrderedIndex(ordered, index, { overlayMode: 'feedback', silent: true });
    }

    switchRelativeDirect(
        offset: number,
        options?: {
            overlayMode?: 'preview' | 'feedback' | 'none';
            viewGroupId?: string | null;
            overlayOptions?: unknown;
            noticeMode?: string;
            silent?: boolean;
        },
    ): Promise<boolean> {
        const opts = options || {};
        const context = this.getRelativeSwitchContext(offset);
        if (!context) return Promise.resolve(false);
        if (context.isEmpty) {
            if (opts.overlayMode === 'preview') {
                this.showSwitchPreviewOverlay(context.ordered, 0, opts.viewGroupId);
            } else if (opts.overlayMode === 'feedback') {
                this.showSwitchFeedbackOverlay(context.ordered, 0, opts.viewGroupId, opts.overlayOptions);
            }
            return Promise.resolve(false);
        }
        return this.switchSessionAtOrderedIndex(context.ordered, context.targetIndex, opts);
    }

    switchRelativeFromCommand(offset: number): Promise<boolean> {
        const context = this.getRelativeSwitchContext(offset);
        if (!context) return Promise.resolve(false);
        if (context.isEmpty) {
            this.showSwitchPreviewOverlay(context.ordered, 0);
            return Promise.resolve(false);
        }
        const previewEnabled = offset > 0 ? this.data.previewNext : this.data.previewPrevious;
        if (previewEnabled && this.hasSwitchOverlay() && !this.switchOverlayEl) {
            this.showSwitchPreviewOverlay(context.ordered, context.currentIndex);
            return Promise.resolve(false);
        }
        return this.switchSessionAtOrderedIndex(context.ordered, context.targetIndex, {
            overlayMode: 'preview',
            silent: true,
        });
    }

    switchRelativeFromStatusBar(offset: number): Promise<boolean> {
        return this.switchRelativeDirect(offset, { overlayMode: 'none', noticeMode: 'replace', silent: true });
    }

    switchRelativeFromScroll(offset: number): Promise<boolean> {
        return this.switchRelativeDirect(offset, { overlayMode: 'none', noticeMode: 'replace', silent: true });
    }

    switchRelative(offset: number): Promise<boolean> {
        return this.switchRelativeFromCommand(offset);
    }

    switchRelativeImmediate(offset: number, options?: { showOverlay?: boolean; overlayOptions?: unknown }): Promise<boolean> {
        const opts = options || {};
        return this.switchRelativeDirect(offset, {
            overlayMode: opts.showOverlay === false ? 'none' : 'feedback',
            overlayOptions: opts.overlayOptions,
            silent: true,
        });
    }

    runSwitchRequest(request: SwitchRequest): void {
        const token = ++this.switchToken;
        this.isSwitchingSession = true;
        this.switchLockAt = Date.now();
        this.performSessionSwitch(request.targetId, request.options || {})
            .catch(() => false)
            .then((ok) => {
                // A chain that outlived its lock must not release a newer switch's.
                const isCurrent = token === this.switchToken;
                if (isCurrent) {
                    this.isSwitchingSession = false;
                    this.switchLockAt = 0;
                }
                // Resolved after the release, so the caller can save right away.
                request.resolve(ok);
                if (!isCurrent || !this.pendingSwitchRequest) return;
                const next = this.pendingSwitchRequest;
                this.pendingSwitchRequest = null;
                this.runSwitchRequest(next);
            });
    }

    switchSession(targetId: string, options?: SwitchOptions): Promise<boolean> {
        const opts = options || {};
        if (this.disposed) return Promise.resolve(false);
        const startupDelayMs = this.getStartupSettleRemainingMs();
        if (startupDelayMs > 0) {
            return new Promise((resolve) => {
                const timer = setTimeout(() => {
                    this.deferredSwitches.delete(timer);
                    resolve(this.switchSession(targetId, opts));
                }, startupDelayMs);
                this.deferredSwitches.set(timer, resolve);
            });
        }

        if (!this.data.sessions[targetId]) return Promise.resolve(false);
        // Going back to the still-active session waits for the running switch
        // instead of breaking its lock: there would be nothing to switch to.
        if (this.isSwitchingSession && targetId !== this.data.activeSessionId) {
            const lockAt = this.switchLockAt || 0;
            const elapsed = lockAt ? Date.now() - lockAt : Number.MAX_SAFE_INTEGER;
            const hasBlockingUi = this.hasBlockingSwitchUi();
            if (!hasBlockingUi && elapsed > 5000) {
                this.isSwitchingSession = false;
                this.switchLockAt = 0;
                if (this.pendingSwitchRequest) {
                    this.pendingSwitchRequest.resolve(false);
                    this.pendingSwitchRequest = null;
                }
            }
        }

        if (targetId === this.data.activeSessionId && !this.isSwitchingSession) return Promise.resolve(false);

        return new Promise((resolve) => {
            const request: SwitchRequest = { targetId, options: opts, resolve };
            if (this.isSwitchingSession) {
                if (this.pendingSwitchRequest) this.pendingSwitchRequest.resolve(false);
                this.pendingSwitchRequest = request;
                return;
            }
            this.runSwitchRequest(request);
        });
    }

    performSessionSwitch(targetId: string, options?: SwitchOptions): Promise<boolean> {
        const L = i18n.L;
        const opts = options || {};
        const target = this.data.sessions[targetId];
        if (!target) return Promise.resolve(false);
        if (target.id === this.data.activeSessionId) return Promise.resolve(false);

        const token = this.switchToken;
        const performSwitch = async (skipCurrentSave: boolean): Promise<boolean> => {
            const current = this.getActiveSession();
            if (current && !skipCurrentSave) {
                this.pushLayoutToHistory(current);
                current.layout = this.getCurrentWorkspaceLayout();
                current.modified = Date.now();
            }
            // Size the window first so the layout renders at its final size.
            const bounds = normalizeWindowBounds(target.windowBounds);
            if (bounds) this.restoreWindowBounds(bounds);
            // The target becomes active only once its layout has loaded, so a
            // failed load can never be saved over the target later.
            try {
                await this.applyWorkspaceLayout(target.layout);
            } catch (error) {
                if (token === this.switchToken) {
                    this.reportLayoutFailure(target.name, error);
                    this.updateStatusBar();
                }
                return false;
            }
            // Superseded by a newer switch, or the target was deleted meanwhile.
            if (token !== this.switchToken || !this.data.sessions[targetId]) return false;
            this.data.activeSessionId = targetId;
            this.updateStatusBar();
            await this.persistData();
            if (opts.switchNoticeMode === 'replace') {
                this.showSessionSwitchNotice(target.name, { durationMs: opts.switchNoticeDurationMs });
            } else if (!opts.silent) {
                this.notify(L.loaded(target.name));
            }
            return true;
        };

        const autoSaveOnSwitch = this.isAutoSaveOnSwitchEnabled();
        const shouldWarn =
            !autoSaveOnSwitch &&
            !opts.skipUnsavedWarning &&
            this.isWarnOnUnsavedSwitchEnabled() &&
            this.isActiveSessionDirty();

        if (shouldWarn) {
            return new Promise((resolve) => {
                this.openUnsavedSwitchModal(
                    L.confirmUnsavedSwitch(target.name),
                    () => {
                        this.saveActiveSession({ silent: true, touchModified: true, beforeSwitch: true })
                            .then(() => performSwitch(true))
                            .then((ok) => resolve(ok))
                            .catch(() => resolve(false));
                    },
                    () => {
                        performSwitch(true)
                            .then((ok) => resolve(ok))
                            .catch(() => resolve(false));
                    },
                    () => resolve(false),
                );
            });
        }

        return performSwitch(!autoSaveOnSwitch);
    }

    setStartupSettleDeadline(deadlineMs: number): number {
        const nextDeadline = typeof deadlineMs === 'number' ? deadlineMs : 0;
        if (this.startupSettleTimer) {
            clearTimeout(this.startupSettleTimer);
            this.startupSettleTimer = null;
        }
        if (nextDeadline <= Date.now()) {
            this.startupSettleStartedAt = 0;
            this.startupSettleUntil = 0;
            return 0;
        }
        this.startupSettleUntil = nextDeadline;
        this.startupSettleTimer = setTimeout(() => {
            this.startupSettleStartedAt = 0;
            this.startupSettleUntil = 0;
            this.startupSettleTimer = null;
        }, nextDeadline - Date.now());
        return this.startupSettleUntil;
    }

    startStartupSettleWindow(durationMs?: number): number {
        const startedAt = Date.now();
        const duration = typeof durationMs === 'number' && durationMs > 0 ? durationMs : STARTUP_SETTLE_MS;
        this.startupSettleStartedAt = startedAt;
        return this.setStartupSettleDeadline(startedAt + duration);
    }

    getStartupSettleRemainingMs(): number {
        const remaining = (this.startupSettleUntil || 0) - Date.now();
        return remaining > 0 ? remaining : 0;
    }

    isStartupSettling(): boolean {
        return this.getStartupSettleRemainingMs() > 0;
    }

    noteStartupLayoutChange(): void {
        if (!this.isStartupSettling()) return;
        const startedAt = this.startupSettleStartedAt || Date.now();
        const maxDeadline = startedAt + STARTUP_SETTLE_MAX_MS;
        const nextDeadline = Math.min(maxDeadline, Date.now() + STARTUP_LAYOUT_CHANGE_SETTLE_MS);
        if (nextDeadline <= (this.startupSettleUntil || 0)) return;
        this.setStartupSettleDeadline(nextDeadline);
        void this.scheduleStartupFlush();
    }

    scheduleStartupFlush(): Promise<boolean> {
        if (this.startupFlushTimer) {
            clearTimeout(this.startupFlushTimer);
            this.startupFlushTimer = null;
        }
        if (!this.isAutoSaveOnSwitchEnabled()) return Promise.resolve(false);
        const delayMs = this.getStartupSettleRemainingMs();
        if (delayMs <= 0) return Promise.resolve(this.flushOnStartup()).then(() => true);
        return new Promise((resolve) => {
            this.startupFlushTimer = setTimeout(() => {
                this.startupFlushTimer = null;
                resolve(Promise.resolve(this.flushOnStartup()).then(() => true));
            }, delayMs);
        });
    }

    flushOnStartup(): Promise<unknown> | void {
        if (!this.isAutoSaveOnSwitchEnabled() || this.isLayoutInFlux()) return;
        const session = this.getActiveSession();
        if (!session) return;
        this.pushLayoutToHistory(session);
        session.layout = this.getCurrentWorkspaceLayout();
        session.modified = Date.now();
        return this.persistData();
    }

    syncSessionCommands(): void {
        const L = i18n.L;
        const ordered = this.getOrderedSessions();

        const oldIds = this._dynamicSessionCommandIds || [];
        for (const id of oldIds) this.removeCommand(id);
        this._dynamicSessionCommandIds = [];

        let dynamicStart: number;
        if (this.data.numberedSwitchCommands) {
            for (let n = 1; n <= 9; n++) {
                const num = n;
                this.removeCommand('switch-to-' + num);
                const session = ordered[num - 1];
                this.addCommand({
                    id: 'switch-to-' + num,
                    name: L.cmdSwitchTo(num, session ? session.name : undefined),
                    checkCallback: (checking: boolean): boolean => {
                        if (!this.data.showActiveSwitchCommand) {
                            const currentOrdered = this.getOrderedSessions();
                            const targetSession = currentOrdered[num - 1];
                            if (targetSession && targetSession.id === this.data.activeSessionId) return false;
                        }
                        if (!checking) void this.switchToIndex(num - 1);
                        return true;
                    },
                });
            }
            dynamicStart = 9;
        } else {
            for (let n = 1; n <= 9; n++) this.removeCommand('switch-to-' + n);
            dynamicStart = 0;
        }

        for (let j = dynamicStart; j < ordered.length; j++) {
            const session = ordered[j];
            const cmdId = 'switch-to-named-' + session.id;
            this.addCommand({
                id: cmdId,
                name: L.cmdSwitchToNamed(session.name),
                checkCallback: (checking: boolean): boolean => {
                    if (!this.data.showActiveSwitchCommand) {
                        if (session.id === this.data.activeSessionId) return false;
                    }
                    if (!checking) void this.switchSessionByIdFromCommand(session.id);
                    return true;
                },
            });
            this._dynamicSessionCommandIds.push(cmdId);
        }
    }

    /** Stop every timer and settle waiting switches; call when the plugin unloads. */
    dispose(): void {
        this.disposed = true;
        this.stopHistorySnapshotTimer();
        this.setStartupSettleDeadline(0);
        if (this.startupFlushTimer) clearTimeout(this.startupFlushTimer);
        this.startupFlushTimer = null;
        this.deferredSwitches.forEach((resolve, timer) => {
            clearTimeout(timer);
            resolve(false);
        });
        this.deferredSwitches.clear();
        if (this.pendingSwitchRequest) this.pendingSwitchRequest.resolve(false);
        this.pendingSwitchRequest = null;
        this.clearSessionSwitchNotice();
    }
}
