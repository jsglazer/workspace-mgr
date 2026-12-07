// The session collection: order, names, create, duplicate, delete, reset,
// and single-workspace export/import.
import * as i18n from '../../i18n';
import { generateId } from '../utils';
import * as layoutUtils from '../layout-utils';
import { recordSessionTombstone } from '../sync';
import { exportFileName, parseWorkspace, serializeWorkspace } from '../workspace-file';
import type { Layout, Session } from '../types';
import { SessionSettings } from './session-settings';

export interface CreateSessionOptions {
    modified?: number;
    isDefault?: boolean;
}

export abstract class SessionStore extends SessionSettings {
    mergeVisibleSessionOrder(visibleOrder: string[]): string[] {
        const fullOrder = Array.isArray(this.data.sessionOrder) ? this.data.sessionOrder : [];
        const visible = Array.isArray(visibleOrder) ? visibleOrder : [];
        const visibleSet: Record<string, boolean> = {};
        for (const id of visible) visibleSet[id] = true;

        let visibleIdx = 0;
        const merged: string[] = [];
        for (const id of fullOrder) {
            if (visibleSet[id]) merged.push(visible[visibleIdx++]);
            else merged.push(id);
        }
        while (visibleIdx < visible.length) merged.push(visible[visibleIdx++]);
        return merged;
    }

    setSessionOrderFromVisible(
        visibleOrder: string[],
        options?: { syncCommands?: boolean; persist?: boolean },
    ): Promise<boolean> {
        const prev = Array.isArray(this.data.sessionOrder) ? this.data.sessionOrder : [];
        const merged = this.mergeVisibleSessionOrder(visibleOrder);
        let changed = prev.length !== merged.length;
        if (!changed) {
            for (let i = 0; i < prev.length; i++) {
                if (prev[i] !== merged[i]) {
                    changed = true;
                    break;
                }
            }
        }
        this.data.sessionOrder = merged;
        if (changed) this.data.sessionOrderModified = Date.now();
        if (!(options && options.syncCommands === false)) this.syncSessionCommands();
        if (options && options.persist === false) return Promise.resolve(changed);
        if (!changed) return Promise.resolve(false);
        return this.persistData().then(() => true);
    }

    /**
     * Move a session one block-neighbour up or down in the saved session order.
     * `visibleIds` is the block the view shows (e.g. one group's sessions), so
     * the session swaps places with its visible neighbour and every session
     * outside the block keeps its slot. Returns false at either end.
     */
    moveSessionInOrder(sessionId: string, offset: number, visibleIds: string[]): Promise<boolean> {
        const visible = visibleIds.filter((id) => !!this.data.sessions[id]);
        const from = visible.indexOf(sessionId);
        const to = from + offset;
        if (from === -1 || offset === 0 || to < 0 || to >= visible.length) return Promise.resolve(false);
        this.syncSessionOrder();
        visible.splice(from, 1);
        visible.splice(to, 0, sessionId);
        return this.setSessionOrderFromVisible(visible).then((changed) => {
            if (changed) this.updateStatusBar();
            return changed;
        });
    }

    /** Reset the saved session order to A–Z by name. */
    sortSessionsByName(): Promise<boolean> {
        const sessions = this.data.sessions;
        this.syncSessionOrder();
        const sorted = this.data.sessionOrder.slice().sort((a, b) => sessions[a].name.localeCompare(sessions[b].name));
        return this.setSessionOrderFromVisible(sorted);
    }

    isSessionNameTaken(name: string, excludeSessionId?: string): boolean {
        const sessions = this.data.sessions || {};
        for (const id of Object.keys(sessions)) {
            if (excludeSessionId && id === excludeSessionId) continue;
            if (!sessions[id]) continue;
            if (sessions[id].name === name) return true;
        }
        return false;
    }

    createSessionValidated(
        name: string,
        options?: { notify?: boolean },
    ): Promise<{ created: boolean; reason: string; name: string; sessionId: string | null }> {
        const L = i18n.L;
        const opts = options || {};
        const rawName = typeof name === 'string' ? name : '';
        let finalName = rawName.trim();
        if (!finalName) {
            if (rawName.length > 0) {
                if (opts.notify !== false) this.notify(L.emptyName);
                return Promise.resolve({ created: false, reason: 'empty', name: '', sessionId: null });
            }
            finalName = this.getNextSessionName();
        }
        if (this.isSessionNameTaken(finalName)) {
            if (opts.notify !== false) this.notify(L.duplicateName);
            return Promise.resolve({ created: false, reason: 'duplicate', name: finalName, sessionId: null });
        }
        if (this.refuseWhileLayoutInFlux(opts.notify === false)) {
            return Promise.resolve({ created: false, reason: 'switching', name: finalName, sessionId: null });
        }
        return this.createSession(finalName).then(() => ({
            created: true,
            reason: '',
            name: finalName,
            sessionId: this.data.activeSessionId,
        }));
    }

    createSessionForViewedGroup(
        name: string,
        viewedGroupId: string | null,
        options?: { notify?: boolean },
    ): Promise<Record<string, unknown>> {
        const groupsEnabled = this.isGroupFeatureEnabled();
        const targetGroupId = groupsEnabled ? viewedGroupId || null : null;
        const beforeActiveGroupId = groupsEnabled ? this.data.activeGroupId || null : null;

        return this.createSessionValidated(name, options).then((result): Promise<Record<string, unknown>> | Record<string, unknown> => {
            const res = result as Record<string, unknown>;
            if (!res || !res.created) return res;
            if (!groupsEnabled) {
                res.viewGroupId = null;
                return res;
            }
            const createdSessionId = res.sessionId as string;
            if (targetGroupId && targetGroupId !== beforeActiveGroupId) {
                return this.moveSessionToGroupExclusive(createdSessionId, targetGroupId).then(() =>
                    this.resolveGroupSelection(targetGroupId).then((selection) => {
                        res.viewGroupId = selection.resolvedGroupId || null;
                        return res;
                    }),
                );
            }
            res.viewGroupId = this.data.activeGroupId || null;
            return res;
        });
    }

    renameSessionById(sessionId: string, newName: string, options?: { notify?: boolean }): Promise<boolean> {
        const L = i18n.L;
        const opts = options || {};
        const session = this.data.sessions[sessionId];
        if (!session) return Promise.resolve(false);
        const normalized = typeof newName === 'string' ? newName.trim() : '';
        if (!normalized) {
            if (opts.notify !== false) this.notify(L.emptyName);
            return Promise.resolve(false);
        }
        if (normalized === session.name) return Promise.resolve(false);
        if (this.isSessionNameTaken(normalized, sessionId)) {
            if (opts.notify !== false) this.notify(L.duplicateName);
            return Promise.resolve(false);
        }
        const oldName = session.name;
        session.name = normalized;
        session.modified = Date.now();
        this.updateStatusBar();
        this.syncSessionCommands();
        return this.persistData().then(() => {
            if (opts.notify !== false) this.notify(L.renamed(oldName, normalized));
            return true;
        });
    }

    getDefaultSessionName(): string {
        return i18n.L.defaultSessionName;
    }

    getAutoSessionName(n: number): string {
        return i18n.L.sessionAutoName(n);
    }

    insertSessionAndActivate(session: Session): void {
        this.data.sessions[session.id] = session;
        this.data.sessionOrder.push(session.id);
        this.data.activeSessionId = session.id;
        this.attachSessionToActiveGroup(session.id);
    }

    createSessionRecord(
        id: string,
        name: string,
        layout: Layout | null | undefined,
        options?: CreateSessionOptions,
    ): Session {
        const opts = options || {};
        const record: Session = {
            id,
            name,
            modified: typeof opts.modified === 'number' ? opts.modified : Date.now(),
            layout: layout ?? undefined,
        };
        if (opts.isDefault) record.isDefault = true;
        return record;
    }

    createSession(name: string): Promise<unknown> {
        const id = generateId();
        const layout = this.applyRibbonSyncToNewLayout(this.getCurrentWorkspaceLayout());
        this.insertSessionAndActivate(this.createSessionRecord(id, name, layout));
        this.updateStatusBar();
        this.syncSessionCommands();
        return this.persistData();
    }

    /** Drop a session and its memberships from the data; no persist, no UI refresh. */
    private removeSessionRecord(sessionId: string): void {
        delete this.data.sessions[sessionId];
        // Tombstone the id so a device that still holds the session cannot sync
        // it back: without this, the merge sees "remote has it, we don't" and
        // re-adds it, and the delete never sticks.
        this.data.deletedSessions = recordSessionTombstone(this.data.deletedSessions, sessionId, Date.now());
        this.data.sessionOrder = this.data.sessionOrder.filter((id) => id !== sessionId);
        if (this.data.sessionGroups) delete this.data.sessionGroups[sessionId];
    }

    async deleteSession(sessionId: string): Promise<boolean> {
        const canDelete = (): boolean =>
            !!this.data.sessions[sessionId] && Object.keys(this.data.sessions).length > 1;
        if (!canDelete()) return false;

        if (this.data.activeSessionId === sessionId) {
            if (this.refuseWhileLayoutInFlux()) return false;
            // Move to the neighbour first: if its layout cannot be loaded, the
            // session is kept rather than leaving the window on a deleted one.
            const order = this.data.sessionOrder;
            const rest = order.filter((id) => id !== sessionId && !!this.data.sessions[id]);
            const nextId =
                rest[Math.min(Math.max(order.indexOf(sessionId), 0), rest.length - 1)] ||
                Object.keys(this.data.sessions).filter((id) => id !== sessionId)[0];
            const next = this.data.sessions[nextId];
            try {
                await this.applyWorkspaceLayout(next.layout);
            } catch (error) {
                this.reportLayoutFailure(next.name, error);
                this.updateStatusBar();
                return false;
            }
            if (!canDelete()) return false;
            if (this.data.activeSessionId === sessionId) {
                this.data.activeSessionId = this.data.sessions[nextId] ? nextId : null;
            }
        }

        this.removeSessionRecord(sessionId);
        if (!this.data.activeSessionId) this.data.activeSessionId = Object.keys(this.data.sessions)[0];
        this.updateStatusBar();
        this.syncSessionCommands();
        await this.persistData();
        return true;
    }

    /** Delete every session but the active one, in a single persist. */
    async deleteAllInactiveSessions(): Promise<number> {
        const all = Object.keys(this.data.sessions || {});
        // Always keep one, even if no valid session is active.
        const keepId = this.getActiveSession()?.id ?? this.data.sessionOrder.filter((id) => !!this.data.sessions[id])[0] ?? all[0];
        const ids = all.filter((id) => id !== keepId);
        if (ids.length === 0) return 0;
        for (const id of ids) this.removeSessionRecord(id);
        this.data.activeSessionId = keepId;
        this.updateStatusBar();
        this.syncSessionCommands();
        await this.persistData();
        return ids.length;
    }

    getNextSessionName(): string {
        const sessions = this.data.sessions;
        const existing: Record<string, boolean> = {};
        for (const key of Object.keys(sessions)) existing[sessions[key].name] = true;
        let n = 1;
        while (existing[this.getAutoSessionName(n)]) n++;
        return this.getAutoSessionName(n);
    }

    resetSessionsToDefault(): Promise<unknown> {
        const id = generateId();
        this.hideSwitchOverlay();
        // Tombstoned like any delete, or Sync would bring the old sessions back.
        for (const oldId of Object.keys(this.data.sessions)) this.removeSessionRecord(oldId);
        this.data.sessionOrder = [];
        this.data.activeSessionId = null;
        this.data.groups = {};
        this.data.groupOrder = [];
        this.data.sessionGroups = {};
        this.data.activeGroupId = null;
        this.data.sessions[id] = this.createSessionRecord(
            id,
            this.getDefaultSessionName(),
            this.getCurrentWorkspaceLayout(),
            { isDefault: true },
        );
        this.data.sessionOrder.push(id);
        this.data.activeSessionId = id;
        this.updateStatusBar();
        this.syncSessionCommands();
        return this.persistData();
    }

    createEmptySession(): Promise<unknown> {
        if (this.refuseWhileLayoutInFlux()) return Promise.resolve(undefined);
        const L = i18n.L;
        const name = this.getNextSessionName();
        this.captureActiveSessionLayoutIfAutoSave();

        const id = generateId();
        const session = this.createSessionRecord(id, name, null);
        this.insertSessionAndActivate(session);

        const leaves: { detach(): void }[] = [];
        this.app.workspace.iterateRootLeaves?.((leaf) => leaves.push(leaf));
        for (const leaf of leaves) leaf.detach();

        session.layout = this.applyRibbonSyncToNewLayout(this.getCurrentWorkspaceLayout());
        this.updateStatusBar();
        this.syncSessionCommands();
        this.notify(L.created(name));
        return this.persistData();
    }

    duplicateCurrentSession(): Promise<unknown> {
        if (this.refuseWhileLayoutInFlux()) return Promise.resolve(undefined);
        const L = i18n.L;
        const name = this.getNextSessionName();
        this.captureActiveSessionLayoutIfAutoSave();
        const id = generateId();
        const layout = this.applyRibbonSyncToNewLayout(this.getCurrentWorkspaceLayout());
        this.insertSessionAndActivate(this.createSessionRecord(id, name, layout));
        this.updateStatusBar();
        this.syncSessionCommands();
        this.notify(L.duplicated(name));
        return this.persistData();
    }

    /** Duplicate an arbitrary session by ID (does NOT switch to the copy). */
    duplicateSession(sessionId: string): Promise<unknown> {
        const L = i18n.L;
        const source = this.data.sessions[sessionId];
        if (!source) return Promise.resolve(undefined);
        const name = this.getNextSessionName();
        const newId = generateId();
        const layout = this.applyRibbonSyncToNewLayout(layoutUtils.cloneLayout(source.layout));
        this.data.sessions[newId] = this.createSessionRecord(newId, name, layout);
        if (source.windowBounds) this.data.sessions[newId].windowBounds = { ...source.windowBounds };
        this.data.sessionOrder.push(newId);
        const groups = (this.data.sessionGroups || {})[sessionId];
        if (groups && groups.length > 0) {
            if (!this.data.sessionGroups) this.data.sessionGroups = {};
            this.data.sessionGroups[newId] = groups.slice();
        }
        this.syncSessionCommands();
        this.notify(L.duplicated(name));
        return this.persistData();
    }

    ensureDefaultSession(): void {
        const hasDefault = Object.values(this.data.sessions).some((s) => s.isDefault);
        if (hasDefault) return;
        const id = generateId();
        this.data.sessions[id] = this.createSessionRecord(
            id,
            this.getDefaultSessionName(),
            this.getCurrentWorkspaceLayout(),
            { isDefault: true },
        );
        this.data.sessionOrder.unshift(id);
        this.data.activeSessionId = id;
        this.updateStatusBar();
        this.syncSessionCommands();
        void this.persistData();
    }

    captureActiveSessionLayoutIfAutoSave(): void {
        const current = this.getActiveSession();
        if (!current || !this.isAutoSaveOnSwitchEnabled()) return;
        this.pushLayoutToHistory(current);
        current.layout = this.getCurrentWorkspaceLayout();
        current.modified = Date.now();
    }

    /** The portable file content for one workspace, or null if it has no saved layout. */
    exportSession(sessionId: string): { fileName: string; content: string } | null {
        const session = this.data.sessions[sessionId];
        if (!session || !session.layout) return null;
        return { fileName: exportFileName(session.name), content: serializeWorkspace(session) };
    }

    /**
     * Add the workspace in an export file as a new session (never replacing one)
     * without switching to it. Returns its name, or null if the file is not valid.
     */
    async importSession(content: string): Promise<string | null> {
        const imported = parseWorkspace(content);
        if (!imported) return null;
        let name = imported.name;
        for (let n = 2; this.isSessionNameTaken(name); n++) name = `${imported.name} (${n})`;
        const id = generateId();
        const session = this.createSessionRecord(id, name, this.applyRibbonSyncToNewLayout(imported.layout));
        if (imported.windowBounds) session.windowBounds = imported.windowBounds;
        this.data.sessions[id] = session;
        this.data.sessionOrder.push(id);
        this.attachSessionToActiveGroup(id);
        this.syncSessionCommands();
        await this.persistData();
        return name;
    }
}
