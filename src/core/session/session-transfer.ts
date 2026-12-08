// Export and import: one workspace, or everything (all workspaces, groups and settings).
import * as i18n from '../../i18n';
import { DEFAULT_DATA, SETTINGS_KEYS } from '../default-data';
import { serializeSettings, SETTINGS_FILE_SUFFIX, type ImportedSettings } from '../settings-file';
import { cloneJson, recordSessionTombstone } from '../sync';
import { generateId } from '../utils';
import { exportFileName, parseWorkspace, serializeWorkspace } from '../workspace-file';
import type { Session, SessionData } from '../types';
import { SessionStore } from './session-store';

export abstract class SessionTransfer extends SessionStore {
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
        const name = this.getFreeSessionName(imported.name);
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

    private getFreeSessionName(wanted: string): string {
        let name = wanted;
        for (let n = 2; this.isSessionNameTaken(name); n++) name = `${wanted} (${n})`;
        return name;
    }

    /** The file content for every workspace, group and setting; `label` names the file. */
    exportSettings(label: string): { fileName: string; content: string } {
        return { fileName: exportFileName(label, SETTINGS_FILE_SUFFIX), content: serializeSettings(this.data) };
    }

    /**
     * Add the file's workspaces and groups to the existing ones. Workspaces get
     * new ids (and a new name if theirs is taken), a group joins the one of the
     * same name, and this vault's settings and ribbon lock are kept. Returns the
     * number of workspaces added.
     */
    async mergeSettings(imported: ImportedSettings): Promise<number> {
        const groupIds: Record<string, string> = {};
        for (const gid of imported.groupOrder) {
            const group = imported.groups[gid];
            if (!group) continue;
            const existing = Object.values(this.data.groups).find((g) => g.name === group.name);
            groupIds[gid] = existing ? existing.id : generateId();
            if (existing) continue;
            this.data.groups[groupIds[gid]] = { id: groupIds[gid], name: group.name };
            this.data.groupOrder.push(groupIds[gid]);
        }
        for (const oldId of imported.sessionOrder) {
            const source = imported.sessions[oldId];
            const id = generateId();
            const layout = this.applyRibbonSyncToNewLayout(cloneJson(source.layout));
            const session = this.createSessionRecord(id, this.getFreeSessionName(source.name), layout);
            if (source.windowBounds) session.windowBounds = { ...source.windowBounds };
            this.data.sessions[id] = session;
            this.data.sessionOrder.push(id);
            const groups = (imported.sessionGroups[oldId] || []).map((gid) => groupIds[gid]);
            if (groups.length > 0) this.data.sessionGroups[id] = Array.from(new Set(groups));
        }
        this.updateStatusBar();
        this.syncSessionCommands();
        await this.persistData();
        return imported.sessionOrder.length;
    }

    /**
     * Make this vault match the file: workspaces, groups, settings and ribbon
     * lock. The file's active workspace is loaded, as the old window layout would
     * otherwise be auto-saved over it; if it cannot be loaded, nothing changes.
     */
    async replaceWithSettings(imported: ImportedSettings): Promise<boolean> {
        if (this.refuseWhileLayoutInFlux()) return false;
        const before = { ...this.data };
        // Committed first, so the layout loads under the imported sidebar and ribbon settings.
        Object.assign(this.data, this.buildReplacement(imported));
        const active = this.getActiveSession();
        try {
            await this.applyWorkspaceLayout(active?.layout);
        } catch (error) {
            // Added keys must go too: a leftover deletion record would drop live sessions.
            for (const key of Object.keys(this.data)) if (!(key in before)) delete this.data[key];
            Object.assign(this.data, before);
            this.reportLayoutFailure(active?.name || '', error);
            this.updateStatusBar();
            // Something may have saved the imported state meanwhile.
            await this.persistData();
            return false;
        }
        i18n.resolveLocale((this.data.language as string) || 'auto');
        this.normalizeGroupFeatureState();
        if (this.isVersionHistoryEnabled()) this.startHistorySnapshotTimer();
        else this.stopHistorySnapshotTimer();
        this.updateStatusBar();
        this.syncSessionCommands();
        await this.persistData();
        return true;
    }

    private buildReplacement(imported: ImportedSettings): Partial<SessionData> {
        const now = Date.now();
        const settings: Record<string, unknown> = {};
        for (const key of SETTINGS_KEYS) {
            settings[key] = cloneJson(key in imported.settings ? imported.settings[key] : DEFAULT_DATA[key]);
        }

        // Ids are kept, so hotkeys and version history survive restoring a file
        // into its own vault. Everything is stamped now, to win the next Sync merge.
        let deletedSessions = { ...this.data.deletedSessions };
        for (const id of Object.keys(this.data.sessions)) {
            if (!imported.sessions[id]) deletedSessions = recordSessionTombstone(deletedSessions, id, now);
        }
        const sessions: Record<string, Session> = {};
        for (const id of imported.sessionOrder) {
            const current = this.data.sessions[id];
            const previous: Session | null = current ? { ...current, history: (current.history || []).slice() } : null;
            this.pushLayoutToHistory(previous);
            sessions[id] = { ...cloneJson(imported.sessions[id]), modified: Math.max(now, (deletedSessions[id] || 0) + 1) };
            if (previous?.history?.length) sessions[id].history = previous.history;
            delete deletedSessions[id];
        }

        // A lock the file does not have is switched off rather than dropped, or
        // Sync would bring it back from another device.
        const lock = imported.ribbonLock || this.getRibbonLock();
        return {
            ...settings,
            sessions,
            deletedSessions,
            sessionOrder: imported.sessionOrder.slice(),
            sessionOrderModified: now,
            groups: cloneJson(imported.groups),
            groupOrder: imported.groupOrder.slice(),
            groupOrderModified: now,
            sessionGroups: cloneJson(imported.sessionGroups),
            activeSessionId: imported.activeSessionId,
            activeGroupId: imported.activeGroupId,
            ribbonLock: lock && { ...lock, enabled: !!imported.ribbonLock && lock.enabled, modified: now },
        };
    }
}
