// Groups: membership, order, the active group, and the group-filtered session list.
import * as i18n from '../../i18n';
import { generateId } from '../utils';
import type { Group, Session } from '../types';
import { SessionHistory } from './session-history';

export abstract class SessionGroups extends SessionHistory {
    abstract switchSession(targetId: string): Promise<boolean>;

    getOrderedSessionsForGroup(groupId: string | null): Session[] {
        const all = this.getOrderedSessionsUnfiltered();
        if (!this.isGroupFeatureEnabled()) return all;
        const targetGroupId = groupId || null;
        if (!targetGroupId) return all;
        const sessionGroups = this.data.sessionGroups || {};
        return all.filter((s) => {
            const groups = sessionGroups[s.id];
            return groups && groups.indexOf(targetGroupId) !== -1;
        });
    }

    getOrderedSessions(): Session[] {
        if (!this.isGroupFeatureEnabled()) return this.getOrderedSessionsUnfiltered();
        return this.getOrderedSessionsForGroup(this.data.activeGroupId);
    }

    isGroupNameTaken(name: string, excludeGroupId?: string): boolean {
        const groups = this.data.groups || {};
        for (const id of Object.keys(groups)) {
            if (excludeGroupId && id === excludeGroupId) continue;
            if (!groups[id]) continue;
            if (groups[id].name === name) return true;
        }
        return false;
    }

    createGroupValidated(name: string, options?: { notify?: boolean }): Promise<string | false> {
        const L = i18n.L;
        const opts = options || {};
        const normalized = typeof name === 'string' ? name.trim() : '';
        if (!normalized) {
            if (opts.notify !== false) this.notify(L.groupEmptyName);
            return Promise.resolve(false);
        }
        if (this.isGroupNameTaken(normalized)) {
            if (opts.notify !== false) this.notify(L.groupDuplicateName);
            return Promise.resolve(false);
        }
        return this.createGroup(normalized);
    }

    renameGroupValidated(groupId: string, newName: string, options?: { notify?: boolean }): Promise<boolean> {
        const L = i18n.L;
        const opts = options || {};
        const groups = this.data.groups || {};
        const group = groups[groupId];
        if (!group) return Promise.resolve(false);
        const normalized = typeof newName === 'string' ? newName.trim() : '';
        if (!normalized) {
            if (opts.notify !== false) this.notify(L.groupEmptyName);
            return Promise.resolve(false);
        }
        if (normalized === group.name) return Promise.resolve(false);
        if (this.isGroupNameTaken(normalized, groupId)) {
            if (opts.notify !== false) this.notify(L.groupDuplicateName);
            return Promise.resolve(false);
        }
        return this.renameGroup(groupId, normalized);
    }

    protected chooseSessionGroupForView(sessionId: string): string | null | undefined {
        if (!this.isGroupFeatureEnabled()) return undefined;
        const data = this.data;
        const groups = data.groups || {};
        const sessionGroups = data.sessionGroups || {};
        const groupIds = Array.isArray(sessionGroups[sessionId]) ? sessionGroups[sessionId] : [];
        const validGroupIds = groupIds.filter((groupId) => !!groups[groupId]);
        if (validGroupIds.length === 0) return null;
        if (validGroupIds.indexOf(data.activeGroupId as string) !== -1) return data.activeGroupId;
        const ordered = this.getOrderedGroupTabIds();
        for (const gid of ordered) {
            if (gid === '__all__') continue;
            if (validGroupIds.indexOf(gid) !== -1) return gid;
        }
        return validGroupIds[0];
    }

    isGroupFeatureEnabled(): boolean {
        return this.data.groupFeatureEnabled !== false;
    }

    normalizeGroupFeatureState(): void {
        if (this.isGroupFeatureEnabled()) return;
        this.data.activeGroupId = null;
    }

    setGroupFeatureEnabled(enabled: boolean): Promise<boolean> {
        const nextEnabled = enabled !== false;
        let changed = this.isGroupFeatureEnabled() !== nextEnabled;
        this.data.groupFeatureEnabled = nextEnabled;
        if (!nextEnabled && this.data.activeGroupId) {
            this.data.activeGroupId = null;
            changed = true;
        }
        if (!nextEnabled) {
            this.hideSwitchOverlay();
            this.hideSearchOverlay();
        }
        this.syncSessionCommands();
        this.updateStatusBar();
        if (!changed) return Promise.resolve(false);
        return this.persistData().then(() => true);
    }

    attachSessionToActiveGroup(sessionId: string): void {
        if (!this.isGroupFeatureEnabled()) return;
        const activeGroupId = this.data.activeGroupId;
        if (!activeGroupId) return;
        if (!this.data.sessionGroups) this.data.sessionGroups = {};
        if (!Array.isArray(this.data.sessionGroups[sessionId])) this.data.sessionGroups[sessionId] = [];
        if (this.data.sessionGroups[sessionId].indexOf(activeGroupId) === -1) {
            this.data.sessionGroups[sessionId].push(activeGroupId);
        }
    }

    getOrderedGroups(): Group[] {
        if (!this.isGroupFeatureEnabled()) return [];
        const groups = this.data.groups || {};
        return (this.data.groupOrder || []).map((id) => groups[id]).filter((g): g is Group => !!g);
    }

    normalizeGroupTabOrder(order: string[]): string[] {
        const groups = this.data.groups || {};
        const input = Array.isArray(order) ? order : [];
        const seen: Record<string, boolean> = {};
        const out: string[] = [];

        for (const gid of input) {
            if (gid !== '__all__' && !groups[gid]) continue;
            if (seen[gid]) continue;
            seen[gid] = true;
            out.push(gid);
        }
        if (!seen.__all__) {
            out.unshift('__all__');
            seen.__all__ = true;
        }
        for (const gid of Object.keys(groups)) {
            if (seen[gid]) continue;
            seen[gid] = true;
            out.push(gid);
        }
        return out;
    }

    getOrderedGroupTabIds(): string[] {
        if (!this.isGroupFeatureEnabled()) return [];
        this.data.groupOrder = this.normalizeGroupTabOrder(this.data.groupOrder);
        return this.data.groupOrder.slice();
    }

    setGroupTabOrder(order: string[], options?: { persist?: boolean }): Promise<boolean> {
        if (!this.isGroupFeatureEnabled()) return Promise.resolve(false);
        const prev = Array.isArray(this.data.groupOrder) ? this.data.groupOrder : [];
        const normalized = this.normalizeGroupTabOrder(order);
        let changed = prev.length !== normalized.length;
        if (!changed) {
            for (let i = 0; i < prev.length; i++) {
                if (prev[i] !== normalized[i]) {
                    changed = true;
                    break;
                }
            }
        }
        this.data.groupOrder = normalized;
        if (changed) this.data.groupOrderModified = Date.now();
        if (options && options.persist === false) return Promise.resolve(changed);
        if (!changed) return Promise.resolve(false);
        return this.persistData().then(() => true);
    }

    /**
     * Move one entry of the group display order by `offset` places. `groupId`
     * is a group id or `'__all__'`, the Ungrouped block, which reorders like any
     * group. `visibleIds` (a subsequence of the order) limits the move to the
     * blocks a view actually shows, so it steps past a hidden neighbour (e.g. an
     * empty Ungrouped block) instead of silently swapping with it. Returns false
     * when the move would leave the list.
     */
    moveGroupInOrder(groupId: string, offset: number, visibleIds?: string[]): Promise<boolean> {
        const order = this.getOrderedGroupTabIds();
        const visible = visibleIds ? visibleIds.filter((id) => order.indexOf(id) !== -1) : order;
        const visIdx = visible.indexOf(groupId);
        const neighbour = visible[visIdx + offset];
        if (visIdx === -1 || offset === 0 || neighbour === undefined) return Promise.resolve(false);
        order.splice(order.indexOf(groupId), 1);
        const at = order.indexOf(neighbour);
        order.splice(offset < 0 ? at : at + 1, 0, groupId);
        return this.setGroupTabOrder(order).then((changed) => {
            if (changed) {
                this.syncSessionCommands();
                this.updateStatusBar();
            }
            return changed;
        });
    }

    /** Reset the group display order to Ungrouped first, then the groups A–Z. */
    sortGroupsByName(): Promise<boolean> {
        const sorted = this.getOrderedGroups()
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((g) => g.id);
        return this.setGroupTabOrder(['__all__', ...sorted]);
    }

    getActiveGroup(): Group | null {
        if (!this.isGroupFeatureEnabled()) return null;
        if (!this.data.activeGroupId) return null;
        return (this.data.groups || {})[this.data.activeGroupId] || null;
    }

    createGroup(name: string): Promise<string> {
        const L = i18n.L;
        const id = generateId();
        if (!this.data.groups) this.data.groups = {};
        this.data.groups[id] = { id, name };
        const nextOrder = Array.isArray(this.data.groupOrder) ? this.data.groupOrder.slice() : [];
        nextOrder.push(id);
        this.data.groupOrder = this.normalizeGroupTabOrder(nextOrder);
        this.notify(L.groupCreated(name));
        return this.persistData().then(() => id);
    }

    deleteGroup(groupId: string): Promise<boolean> {
        const L = i18n.L;
        if (!this.data.groups || !this.data.groups[groupId]) return Promise.resolve(false);
        const name = this.data.groups[groupId].name;
        delete this.data.groups[groupId];
        const nextOrder = (this.data.groupOrder || []).filter((gid) => gid !== groupId);
        this.data.groupOrder = this.normalizeGroupTabOrder(nextOrder);
        void this.removeGroupMembershipFromAllSessions(groupId, { persist: false });
        if (this.data.activeGroupId === groupId) this.data.activeGroupId = null;
        this.updateStatusBar();
        this.syncSessionCommands();
        this.notify(L.groupDeleted(name));
        return this.persistData().then(() => true);
    }

    renameGroup(groupId: string, newName: string): Promise<boolean> {
        const L = i18n.L;
        if (!this.data.groups || !this.data.groups[groupId]) return Promise.resolve(false);
        const oldName = this.data.groups[groupId].name;
        this.data.groups[groupId].name = newName;
        this.updateStatusBar();
        this.notify(L.groupRenamed(oldName, newName));
        return this.persistData().then(() => true);
    }

    /** Duplicate a group as a new empty-name-collision-free group with the same session membership (sessions are not duplicated, just re-linked). */
    duplicateGroup(groupId: string): Promise<string | false> {
        const L = i18n.L;
        const groups = this.data.groups || {};
        const source = groups[groupId];
        if (!source) return Promise.resolve(false);

        let name = `${source.name} copy`;
        let n = 2;
        while (this.isGroupNameTaken(name)) {
            name = `${source.name} copy ${n}`;
            n++;
        }
        const memberIds = this.getGroupSessionIds(groupId);

        return this.createGroup(name).then((newGroupId) => {
            if (!this.data.sessionGroups) this.data.sessionGroups = {};
            for (const sessionId of memberIds) {
                if (!Array.isArray(this.data.sessionGroups[sessionId])) this.data.sessionGroups[sessionId] = [];
                if (this.data.sessionGroups[sessionId].indexOf(newGroupId) === -1) {
                    this.data.sessionGroups[sessionId].push(newGroupId);
                }
            }
            this.syncSessionCommands();
            this.updateStatusBar();
            this.notify(L.groupDuplicated(name));
            return this.persistData().then(() => newGroupId);
        });
    }

    setActiveGroup(groupId: string | null): Promise<boolean> {
        if (!this.isGroupFeatureEnabled()) return Promise.resolve(false);
        const nextGroupId = groupId || null;
        if (nextGroupId && (!this.data.groups || !this.data.groups[nextGroupId])) return Promise.resolve(false);

        const commitGroup = (): Promise<boolean> => {
            this.data.activeGroupId = nextGroupId;
            this.syncSessionCommands();
            this.updateStatusBar();
            return this.persistData().then(() => true);
        };

        if (!nextGroupId) return commitGroup();

        const sessionGroups = this.data.sessionGroups || {};
        const targetSessions = this.getOrderedSessionsUnfiltered().filter((s) => {
            const groups = sessionGroups[s.id];
            return groups && groups.indexOf(nextGroupId) !== -1;
        });
        if (targetSessions.length === 0) return Promise.resolve(false);

        const activeId = this.data.activeSessionId;
        const isInTarget = targetSessions.some((s) => s.id === activeId);
        if (isInTarget) return commitGroup();

        return this.switchSession(targetSessions[0].id).then((switched) => {
            if (!switched) return false;
            return commitGroup();
        });
    }

    exitGroup(): Promise<boolean> {
        return this.setActiveGroup(null);
    }

    getRelativeGroupId(baseGroupId: string | null, offset: number): string | null | undefined {
        if (!this.isGroupFeatureEnabled()) return undefined;
        const ordered = this.getOrderedGroups();
        if (ordered.length === 0) return undefined;
        const currentId = baseGroupId || null;
        if (!currentId) {
            const edgeIdx = offset > 0 ? 0 : ordered.length - 1;
            return ordered[edgeIdx].id;
        }
        let currentIdx = -1;
        for (let i = 0; i < ordered.length; i++) {
            if (ordered[i].id === currentId) {
                currentIdx = i;
                break;
            }
        }
        if (currentIdx === -1) return ordered[0].id;
        const nextIdx = currentIdx + offset;
        if (nextIdx < 0 || nextIdx >= ordered.length) return null;
        return ordered[nextIdx].id;
    }

    resolveGroupSelection(
        groupId: string | null,
    ): Promise<{ switched: boolean; targetGroupId: string | null; resolvedGroupId: string | null; sessions: Session[] }> {
        if (!this.isGroupFeatureEnabled()) {
            return Promise.resolve({
                switched: false,
                targetGroupId: null,
                resolvedGroupId: null,
                sessions: this.getOrderedSessionsUnfiltered(),
            });
        }
        const targetGroupId = groupId || null;
        const targetSessions = this.getOrderedSessionsForGroup(targetGroupId);
        return this.setActiveGroup(targetGroupId).then((switched) => {
            let resolvedGroupId: string | null;
            if (switched) resolvedGroupId = this.data.activeGroupId || null;
            else if (targetSessions.length === 0) resolvedGroupId = targetGroupId;
            else resolvedGroupId = this.data.activeGroupId || null;
            return {
                switched,
                targetGroupId,
                resolvedGroupId,
                sessions: this.getOrderedSessionsForGroup(resolvedGroupId),
            };
        });
    }

    switchGroupRelative(offset: number): Promise<boolean> {
        if (!this.isGroupFeatureEnabled()) return Promise.resolve(false);
        const targetGroupId = this.getRelativeGroupId(this.data.activeGroupId, offset);
        if (typeof targetGroupId === 'undefined') return Promise.resolve(false);
        return this.setActiveGroup(targetGroupId);
    }

    removeGroupMembershipFromAllSessions(groupId: string, options?: { persist?: boolean }): Promise<boolean> {
        if (!groupId) return Promise.resolve(false);
        const sg = this.data.sessionGroups || {};
        let changed = false;
        for (const key of Object.keys(sg)) {
            const arr = sg[key];
            const idx = arr.indexOf(groupId);
            if (idx !== -1) {
                arr.splice(idx, 1);
                changed = true;
                if (arr.length === 0) delete sg[key];
            }
        }
        if (!changed) return Promise.resolve(false);
        this.syncSessionCommands();
        if (options && options.persist === false) return Promise.resolve(true);
        return this.persistData().then(() => true);
    }

    removeAllSessionsFromGroup(groupId: string, options?: { persist?: boolean }): Promise<boolean> {
        if (!groupId) return Promise.resolve(false);
        const groups = this.data.groups || {};
        if (!groups[groupId]) return Promise.resolve(false);
        return this.removeGroupMembershipFromAllSessions(groupId, options);
    }

    moveSessionToGroupExclusive(sessionId: string, groupId: string, options?: { persist?: boolean }): Promise<boolean> {
        if (!this.data.sessions[sessionId]) return Promise.resolve(false);
        if (!this.data.groups || !this.data.groups[groupId]) return Promise.resolve(false);
        if (!this.data.sessionGroups) this.data.sessionGroups = {};
        const prev = this.data.sessionGroups[sessionId] || [];
        const changed = prev.length !== 1 || prev[0] !== groupId;
        if (!changed) return Promise.resolve(false);
        this.data.sessionGroups[sessionId] = [groupId];
        this.syncSessionCommands();
        if (options && options.persist === false) return Promise.resolve(true);
        return this.persistData().then(() => true);
    }

    clearAllGroups(options?: { persist?: boolean }): Promise<boolean> {
        const groupCount = Object.keys(this.data.groups || {}).length;
        const sessionGroupCount = Object.keys(this.data.sessionGroups || {}).length;
        const hasActiveGroup = !!this.data.activeGroupId;
        const hadCustomOrder = Array.isArray(this.data.groupOrder)
            ? this.data.groupOrder.some((id) => id !== '__all__')
            : false;
        const changed = groupCount > 0 || sessionGroupCount > 0 || hasActiveGroup || hadCustomOrder;

        this.data.sessionGroups = {};
        this.data.groups = {};
        this.data.groupOrder = this.normalizeGroupTabOrder([]);
        this.data.activeGroupId = null;
        this.syncSessionCommands();
        this.updateStatusBar();
        if (!changed) return Promise.resolve(false);
        if (options && options.persist === false) return Promise.resolve(true);
        return this.persistData().then(() => true);
    }

    addSessionToGroup(sessionId: string, groupId: string): Promise<boolean> {
        if (!this.data.sessions[sessionId]) return Promise.resolve(false);
        if (!this.data.groups || !this.data.groups[groupId]) return Promise.resolve(false);
        if (!this.data.sessionGroups) this.data.sessionGroups = {};
        if (!this.data.sessionGroups[sessionId]) this.data.sessionGroups[sessionId] = [];
        if (this.data.sessionGroups[sessionId].indexOf(groupId) !== -1) return Promise.resolve(false);
        this.data.sessionGroups[sessionId].push(groupId);
        this.syncSessionCommands();
        return this.persistData().then(() => true);
    }

    removeSessionFromGroup(sessionId: string, groupId: string): Promise<boolean> {
        if (!this.data.sessionGroups || !this.data.sessionGroups[sessionId]) return Promise.resolve(false);
        const arr = this.data.sessionGroups[sessionId];
        const idx = arr.indexOf(groupId);
        if (idx === -1) return Promise.resolve(false);
        arr.splice(idx, 1);
        if (arr.length === 0) delete this.data.sessionGroups[sessionId];
        this.syncSessionCommands();
        return this.persistData().then(() => true);
    }

    getGroupSessionIds(groupId: string): string[] {
        const sg = this.data.sessionGroups || {};
        const result: string[] = [];
        for (const key of Object.keys(sg)) {
            if (sg[key].indexOf(groupId) !== -1) result.push(key);
        }
        return result;
    }
}
