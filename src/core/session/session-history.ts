// Version history: snapshots, compaction, restore, and the snapshot timer.
import * as i18n from '../../i18n';
import * as layoutUtils from '../layout-utils';
import type { HistoryEntry, Session } from '../types';
import { SessionCore } from './session-core';

const HOUR = 3600000;
const DAY = 86400000;
const WEEK = 7 * DAY;
const MAX_HISTORY = 45;

export abstract class SessionHistory extends SessionCore {
    private _historySnapshotTimer: ReturnType<typeof setInterval> | null = null;

    isVersionHistoryEnabled(): boolean {
        return !!this.data.versionHistoryEnabled;
    }

    getVersionHistorySnapshotInterval(): number {
        const val = this.data.versionHistorySnapshotInterval;
        if (typeof val !== 'number' || val < 1) return 5;
        return val;
    }

    isVersionHistoryCtrlRmbEnabled(): boolean {
        return this.data.versionHistoryCtrlRmbRestore !== false;
    }

    isVersionHistoryConfirmRestoreEnabled(): boolean {
        return this.data.versionHistoryConfirmRestore !== false;
    }

    countPanesInLayout(layout: unknown): number {
        let count = 0;
        const walk = (node: unknown): void => {
            if (!node || typeof node !== 'object') return;
            const n = node as Record<string, unknown>;
            if (n.type === 'leaf') {
                count++;
                return;
            }
            if (Array.isArray(n.children)) for (const child of n.children) walk(child);
            if (n.main) walk(n.main);
        };
        const root = layout as Record<string, unknown> | null;
        if (root && root.main) walk(root.main);
        return count;
    }

    compactHistory(history: HistoryEntry[]): HistoryEntry[] {
        if (!history || history.length === 0) return [];
        const now = Date.now();
        history.sort((a, b) => b.savedAt - a.savedAt);
        const result: HistoryEntry[] = [];
        const buckets: Record<string, boolean> = {};

        for (const entry of history) {
            const age = now - entry.savedAt;
            let key: string;
            if (age <= HOUR) {
                result.push(entry);
            } else if (age <= DAY) {
                key = 'h' + Math.floor(age / HOUR);
                if (!buckets[key]) {
                    buckets[key] = true;
                    result.push(entry);
                }
            } else if (age <= WEEK) {
                key = 'd' + Math.floor(age / DAY);
                if (!buckets[key]) {
                    buckets[key] = true;
                    result.push(entry);
                }
            } else if (age <= 30 * DAY) {
                key = 'w' + Math.floor(age / WEEK);
                if (!buckets[key]) {
                    buckets[key] = true;
                    result.push(entry);
                }
            }
        }
        if (result.length > MAX_HISTORY) result.length = MAX_HISTORY;
        return result;
    }

    pushLayoutToHistory(session: Session | null): void {
        if (!this.isVersionHistoryEnabled()) return;
        if (!session || !session.layout) return;
        if (!session.history) session.history = [];
        const lastEntry = session.history.length > 0 ? session.history[0] : null;
        if (lastEntry && this.layoutsEqualStructural(session.layout, lastEntry.layout)) return;
        session.history.unshift({ layout: layoutUtils.cloneLayout(session.layout), savedAt: Date.now() });
        session.history = this.compactHistory(session.history);
    }

    async restoreFromHistoryEntry(sessionId: string, entryIndex: number): Promise<boolean> {
        const entry = this.data.sessions[sessionId]?.history?.[entryIndex];
        if (!entry) return false;
        if (sessionId === this.data.activeSessionId) {
            if (this.refuseWhileLayoutInFlux()) return false;
            try {
                await this.applyWorkspaceLayout(entry.layout);
            } catch (error) {
                this.reportLayoutFailure(this.data.sessions[sessionId]?.name || '', error);
                this.updateStatusBar();
                return false;
            }
        }
        // Looked up again: a Sync merge may have replaced or removed it meanwhile.
        const session = this.data.sessions[sessionId];
        if (!session) return false;
        this.pushLayoutToHistory(session);
        session.layout = layoutUtils.cloneLayout(entry.layout);
        session.modified = Date.now();
        this.updateStatusBar();
        await this.persistData();
        return true;
    }

    quickRestoreLatestHistory(): Promise<boolean> {
        const L = i18n.L;
        const session = this.getActiveSession();
        if (!session || !session.history || session.history.length === 0) {
            this.notify(L.historyNoEntries);
            return Promise.resolve(false);
        }
        return this.restoreFromHistoryEntry(session.id, 0).then((ok) => {
            if (ok) this.notify(L.historyQuickRestored(session.name));
            return ok;
        });
    }

    clearVersionHistoryEntries(): boolean {
        const sessions = (this.data && this.data.sessions) || {};
        let changed = false;
        for (const id of Object.keys(sessions)) {
            const session = sessions[id];
            if (!session || !Object.prototype.hasOwnProperty.call(session, 'history')) continue;
            delete session.history;
            changed = true;
        }
        return changed;
    }

    startHistorySnapshotTimer(): void {
        this.stopHistorySnapshotTimer();
        if (!this.isVersionHistoryEnabled()) return;
        if (!this.isAutoSaveOnSwitchEnabled()) return;
        const intervalMs = this.getVersionHistorySnapshotInterval() * 60000;
        this._historySnapshotTimer = setInterval(() => {
            if (!this.isVersionHistoryEnabled() || !this.isAutoSaveOnSwitchEnabled()) {
                this.stopHistorySnapshotTimer();
                return;
            }
            if (this.isLayoutInFlux()) return;
            const session = this.getActiveSession();
            if (!session) return;
            const currentLayout = this.getCurrentWorkspaceLayout();
            if (this.layoutsEqualStructural(session.layout, currentLayout)) return;
            this.pushLayoutToHistory(session);
            session.layout = currentLayout;
            session.modified = Date.now();
            void this.persistData();
        }, intervalMs);
    }

    stopHistorySnapshotTimer(): void {
        if (this._historySnapshotTimer) {
            clearInterval(this._historySnapshotTimer);
            this._historySnapshotTimer = null;
        }
    }
}
