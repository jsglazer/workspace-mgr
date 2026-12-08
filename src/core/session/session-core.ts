// Base layer of SessionService: shared state, the injected collaborators, the
// active session, and loading/comparing layouts. SessionService is one object
// built up in layers, one file per concern:
//   SessionCore -> SessionHistory -> SessionGroups -> SessionSettings
//   -> SessionStore -> SessionTransfer -> SessionService
// None of them import `obsidian`.
import * as i18n from '../../i18n';
import * as layoutUtils from '../layout-utils';
import { normalizeRibbonLock, withoutRibbon, type RibbonLock } from '../ribbon-lock';
import type { AppLike } from '../host';
import type { Layout, Session, SessionData } from '../types';
import type { SessionServiceDeps } from './session-deps';

const LAYOUT_FLUX_MAX_MS = 30000;

// The injected collaborators become members of the service.
export interface SessionCore extends SessionServiceDeps {}

export abstract class SessionCore {
    data!: SessionData;
    app!: AppLike;

    isSwitchingSession = false;
    switchLockAt = 0;
    private layoutsBeingApplied = 0;
    private layoutApplyStartedAt = 0;

    constructor(deps: SessionServiceDeps) {
        Object.assign(this, deps);
    }

    abstract syncSessionCommands(): void;

    syncSessionOrder(): void {
        const sessions = this.data.sessions;
        this.data.sessionOrder = this.data.sessionOrder.filter((id) => !!sessions[id]);
        const inOrder: Record<string, boolean> = {};
        for (const id of this.data.sessionOrder) inOrder[id] = true;
        const missing = Object.keys(sessions).filter((id) => !inOrder[id]);
        missing.sort((a, b) => {
            if (sessions[a].isDefault) return -1;
            if (sessions[b].isDefault) return 1;
            return sessions[a].name.localeCompare(sessions[b].name);
        });
        for (const id of missing) {
            if (sessions[id].isDefault) this.data.sessionOrder.unshift(id);
            else this.data.sessionOrder.push(id);
        }
    }

    getOrderedSessionsUnfiltered(): Session[] {
        const sessions = this.data.sessions;
        return this.data.sessionOrder.map((id) => sessions[id]).filter((s): s is Session => !!s);
    }

    getSessionIndex(sessions: Session[], sessionId: string | null): number {
        const idx = this.findSessionIndex(sessions, sessionId);
        return idx === -1 ? 0 : idx;
    }

    findSessionIndex(sessions: Session[], sessionId: string | null): number {
        if (!sessions || sessions.length === 0) return -1;
        for (let i = 0; i < sessions.length; i++) {
            if (sessions[i] && sessions[i].id === sessionId) return i;
        }
        return -1;
    }

    findActiveSessionIndex(sessions: Session[]): number {
        return this.findSessionIndex(sessions, this.data.activeSessionId);
    }

    getActiveSessionIndex(sessions: Session[]): number {
        return this.getSessionIndex(sessions, this.data.activeSessionId);
    }

    getActiveSession(): Session | null {
        if (!this.data.activeSessionId) return null;
        return this.data.sessions[this.data.activeSessionId] || null;
    }

    serializeLayout(layout: unknown): string {
        return layoutUtils.serializeLayout(layout);
    }

    layoutsEqual(a: unknown, b: unknown): boolean {
        return layoutUtils.layoutsEqual(a, b);
    }

    layoutsEqualStructural(a: unknown, b: unknown): boolean {
        const restoreScope = this.getWorkspaceRestoreScope();
        // While the ribbon is locked every layout shows the pinned ribbon, so a
        // session's stale ribbon snapshot is not a change worth flagging.
        if (this.isRibbonLocked()) return layoutUtils.layoutsEqualStructural(withoutRibbon(a), withoutRibbon(b), { restoreScope });
        return layoutUtils.layoutsEqualStructural(a, b, { restoreScope });
    }

    isSidebarRestoreEnabled(): boolean {
        return this.data.restoreSidebars !== false;
    }

    getWorkspaceRestoreScope(): 'full' | 'main-only' {
        return this.isSidebarRestoreEnabled() ? 'full' : 'main-only';
    }

    buildLayoutForRestore(layout: Layout | null | undefined): Layout | null | undefined {
        if (!layout) return layout;
        if (this.isSidebarRestoreEnabled()) return layoutUtils.cloneLayout(layout);
        let currentLayout: Layout | null = null;
        try {
            currentLayout = this.getCurrentWorkspaceLayout();
        } catch {
            currentLayout = null;
        }
        return layoutUtils.mergeMainLayoutIntoCurrent(layout, currentLayout);
    }

    /** True while a layout is being swapped, when the live layout belongs to no session yet. */
    isLayoutInFlux(): boolean {
        // A hung changeLayout must not block saving for good.
        const recent = (at: number): boolean => !at || Date.now() - at < LAYOUT_FLUX_MAX_MS;
        return (
            (this.isSwitchingSession && recent(this.switchLockAt)) ||
            (this.layoutsBeingApplied > 0 && recent(this.layoutApplyStartedAt))
        );
    }

    /** Guard for user actions that would store or replace the live layout mid-swap. */
    protected refuseWhileLayoutInFlux(silent?: boolean): boolean {
        if (!this.isLayoutInFlux()) return false;
        if (!silent) this.notify(i18n.L.switchInProgress);
        return true;
    }

    /**
     * Load a saved layout into the window. Rejects when Obsidian cannot load it,
     * so callers must only commit state (active session, layouts) on success.
     */
    async applyWorkspaceLayout(layout: Layout | null | undefined): Promise<void> {
        if (!layout) return;
        this.layoutsBeingApplied++;
        this.layoutApplyStartedAt = Date.now();
        try {
            await this.changeWorkspaceLayout(this.buildLayoutForRestore(layout));
        } finally {
            this.layoutsBeingApplied--;
        }
        this.onLayoutApplied();
    }

    protected reportLayoutFailure(sessionName: string, error: unknown): void {
        console.error('[workspace-mgr] could not load the layout of "' + sessionName + '"', error);
        this.notify(i18n.L.layoutLoadFailed(sessionName));
    }

    getRibbonLock(): RibbonLock | null {
        return normalizeRibbonLock(this.data.ribbonLock);
    }

    isRibbonLocked(): boolean {
        const lock = this.getRibbonLock();
        return !!(lock && lock.enabled);
    }

    isAutoSaveOnSwitchEnabled(): boolean {
        return this.data.autoSaveOnSwitch !== false;
    }

    protected persistIfNeeded(options?: { persist?: boolean }): Promise<unknown> {
        if (options && options.persist === false) return Promise.resolve(true);
        return this.persistData();
    }
}
