import { describe, test, expect, beforeAll, afterEach, vi } from 'vitest';
import * as i18n from '../src/i18n';
import type { SessionServiceDeps } from '../src/core/session-service';
import type { AppLike } from '../src/core/host';
import type { Layout, SessionData } from '../src/core/types';
import { makePersistenceService, makeSessionService } from './helpers/services';

// Regression tests for the 20261111 audit (Update018): session core.
beforeAll(() => {
    i18n.resolveLocale('en');
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/** Let pending promise chains run (fake timers do not touch promises). */
async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

function setup(data: Partial<SessionData> = {}, deps: Partial<SessionServiceDeps> = {}) {
    const notices: string[] = [];
    const persist = vi.fn(() => Promise.resolve());
    /** One entry per changeLayout call, settled by the test. */
    const loads: { layout: unknown; resolve: () => void; reject: (e: Error) => void }[] = [];
    const svc = makeSessionService({
        persistData: persist,
        notify: (m) => notices.push(m),
        getCurrentWorkspaceLayout: () => ({ main: { live: true } }) as Layout,
        changeWorkspaceLayout: (layout) =>
            new Promise<void>((resolve, reject) => loads.push({ layout, resolve, reject })),
        ...deps,
    });
    svc.app = { workspace: {} } as unknown as AppLike;
    const session = (id: string) => ({ id, name: id.toUpperCase(), layout: { main: { [id]: true } }, modified: 1 });
    svc.data = {
        activeSessionId: 'a',
        sessions: { a: session('a'), b: session('b'), c: session('c') },
        sessionOrder: ['a', 'b', 'c'],
        sessionGroups: {},
        groups: {},
        groupOrder: [],
        activeGroupId: null,
        autoSaveOnSwitch: false,
        warnOnUnsavedSwitch: false,
        versionHistoryEnabled: true,
        ...data,
    } as unknown as SessionData;
    return { svc, notices, persist, loads };
}

describe('a layout that fails to load', () => {
    const failing: Partial<SessionServiceDeps> = { changeWorkspaceLayout: () => Promise.reject(new Error('bad view')) };

    test('switch: the previous session stays active, nothing is persisted, the user is told', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { svc, notices, persist } = setup({}, failing);
        expect(await svc.switchSession('b')).toBe(false);
        expect(svc.data.activeSessionId).toBe('a');
        expect(persist).not.toHaveBeenCalled();
        expect(notices).toEqual([i18n.L.layoutLoadFailed('B')]);
        // The next save therefore goes to A, not over B.
        await svc.saveActiveSession({ silent: true });
        expect(svc.data.sessions.b.layout).toEqual({ main: { b: true } });
    });

    test('a synchronous throw is handled the same way', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { svc, notices } = setup({}, {
            changeWorkspaceLayout: () => {
                throw new Error('bad view');
            },
        });
        expect(await svc.switchSession('b')).toBe(false);
        expect(svc.data.activeSessionId).toBe('a');
        expect(notices).toHaveLength(1);
        expect(svc.isLayoutInFlux()).toBe(false);
    });

    test('delete: the active session is kept', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { svc, notices, persist } = setup({}, failing);
        expect(await svc.deleteSession('a')).toBe(false);
        expect(svc.data.sessions.a).toBeDefined();
        expect(svc.data.activeSessionId).toBe('a');
        expect(svc.data.deletedSessions).toBeUndefined();
        expect(persist).not.toHaveBeenCalled();
        expect(notices).toEqual([i18n.L.layoutLoadFailed('B')]);
    });

    test('history restore: the stored layout is kept', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { svc, notices, persist } = setup({}, failing);
        svc.data.sessions.a.history = [{ savedAt: Date.now(), layout: { main: { old: true } } }];
        expect(await svc.restoreFromHistoryEntry('a', 0)).toBe(false);
        expect(svc.data.sessions.a.layout).toEqual({ main: { a: true } });
        expect(svc.data.sessions.a.history).toHaveLength(1);
        expect(persist).not.toHaveBeenCalled();
        expect(notices).toEqual([i18n.L.layoutLoadFailed('A')]);
    });
});

describe('while a layout is loading', () => {
    test('a manual save is refused and stores nothing', async () => {
        const { svc, notices, persist, loads } = setup();
        const switching = svc.switchSession('b', { silent: true });
        expect(await svc.saveActiveSession()).toBe(false);
        expect(await svc.overwriteSessionWithCurrentLayout('c')).toBe(false);
        expect((await svc.saveCurrentLayoutAsSessionName('New')).saved).toBe(false);
        expect(notices).toEqual([i18n.L.switchInProgress, i18n.L.switchInProgress, i18n.L.switchInProgress]);
        expect(persist).not.toHaveBeenCalled();
        loads[0].resolve();
        expect(await switching).toBe(true);
        expect(svc.data.activeSessionId).toBe('b');
        expect(svc.data.sessions.a.layout).toEqual({ main: { a: true } });
        expect(svc.data.sessions.b.layout).toEqual({ main: { b: true } });
        expect(await svc.saveActiveSession()).toBe(true);
    });

    test('the snapshot timer and the startup flush skip', async () => {
        vi.useFakeTimers();
        const { svc, persist, loads } = setup({ versionHistorySnapshotInterval: 1 });
        svc.data.autoSaveOnSwitch = true;
        svc.startHistorySnapshotTimer();
        const switching = svc.switchSession('b', { silent: true });
        const savedA = svc.data.sessions.a.modified;
        vi.setSystemTime(Date.now() + 5);
        // Fire the interval without letting the 30 s hang limit pass.
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        vi.advanceTimersByTime(60000);
        void svc.flushOnStartup();
        expect(persist).not.toHaveBeenCalled();
        expect(svc.data.sessions.a.modified).toBe(savedA);
        loads[0].resolve();
        await switching;
        expect(svc.data.sessions.b.layout).toEqual({ main: { b: true } });
        svc.dispose();
    });

    test('"Save and switch" still saves, although the switch holds the lock', async () => {
        const { svc, loads } = setup(
            { warnOnUnsavedSwitch: true },
            { openUnsavedSwitchModal: (_m, onSave) => onSave() },
        );
        const switching = svc.switchSession('b', { silent: true });
        await settle();
        loads[0].resolve();
        expect(await switching).toBe(true);
        expect(svc.data.sessions.a.layout).toEqual({ main: { live: true } });
    });

    test('a load that never finishes stops blocking saves after a while', async () => {
        const { svc } = setup();
        void svc.switchSession('b');
        const later = Date.now() + 31000;
        vi.spyOn(Date, 'now').mockReturnValue(later);
        expect(await svc.saveActiveSession({ silent: true })).toBe(true);
    });
});

describe('a switch that outlives its lock', () => {
    test('cannot release the newer switch or take over the active session', async () => {
        const { svc, loads } = setup();
        const first = svc.switchSession('b', { silent: true });
        const later = Date.now() + 6000;
        vi.spyOn(Date, 'now').mockReturnValue(later);
        const second = svc.switchSession('c', { silent: true });
        expect(loads).toHaveLength(2);

        loads[0].resolve();
        expect(await first).toBe(false);
        await settle();
        expect(svc.isSwitchingSession).toBe(true);
        expect(svc.data.activeSessionId).toBe('a');

        loads[1].resolve();
        expect(await second).toBe(true);
        await settle();
        expect(svc.isSwitchingSession).toBe(false);
        expect(svc.data.activeSessionId).toBe('c');
    });
});

describe('bulk delete and reset', () => {
    test('deleteAllInactiveSessions persists once and tombstones every id', async () => {
        const { svc, persist } = setup({ sessionGroups: { b: ['g'] } });
        expect(await svc.deleteAllInactiveSessions()).toBe(2);
        expect(persist).toHaveBeenCalledTimes(1);
        expect(Object.keys(svc.data.sessions)).toEqual(['a']);
        expect(svc.data.sessionOrder).toEqual(['a']);
        expect(svc.data.sessionGroups).toEqual({});
        expect(Object.keys(svc.data.deletedSessions!).sort()).toEqual(['b', 'c']);
    });

    test('deleteAllInactiveSessions keeps one session when none is active', async () => {
        const { svc } = setup({ activeSessionId: null });
        expect(await svc.deleteAllInactiveSessions()).toBe(2);
        expect(svc.data.activeSessionId).toBe('a');
    });

    test('a reset survives a Sync copy from a device that still has the old sessions', async () => {
        const { svc } = setup();
        const remote = JSON.parse(JSON.stringify(svc.data)) as SessionData;
        await svc.resetSessionsToDefault();
        const defaultId = svc.data.activeSessionId as string;

        const persistence = makePersistenceService({ syncSessionOrder: () => svc.syncSessionOrder() });
        persistence.data = svc.data;
        persistence.recordSessionStorageState(1, 1, svc.data);
        persistence.applyExternalDataJson(remote);
        expect(Object.keys(svc.data.sessions)).toEqual([defaultId]);
    });
});

describe('prompts, timers and commands', () => {
    test('cancelling the default-session name prompt resolves false and saves nothing', async () => {
        const { svc, persist } = setup({}, { promptSessionName: (o) => o.onCancel() });
        Object.assign(svc.data.sessions.a, { isDefault: true, name: svc.getDefaultSessionName() });
        expect(await svc.saveActiveSession()).toBe(false);
        expect(persist).not.toHaveBeenCalled();
    });

    test('dispose clears every timer and settles waiting switches', async () => {
        vi.useFakeTimers();
        const { svc, persist } = setup({ autoSaveOnSwitch: true });
        svc.startStartupSettleWindow();
        void svc.scheduleStartupFlush();
        svc.startHistorySnapshotTimer();
        const waiting = svc.switchSession('b');
        expect(vi.getTimerCount()).toBe(4);
        svc.dispose();
        expect(vi.getTimerCount()).toBe(0);
        expect(await waiting).toBe(false);
        expect(await svc.switchSession('b')).toBe(false);
        expect(persist).not.toHaveBeenCalled();
    });

    test('next/previous switch at once when the host has no preview overlay', async () => {
        const { svc } = setup(
            { previewNext: true, previewPrevious: true },
            { hasSwitchOverlay: () => false, changeWorkspaceLayout: () => Promise.resolve() },
        );
        expect(await svc.switchRelative(1)).toBe(true);
        expect(svc.data.activeSessionId).toBe('b');
    });

    test('a new switch notice replaces the previous one and keeps its duration', () => {
        const hide = vi.fn();
        const showTimedNotice = vi.fn(() => ({ hide }));
        const { svc } = setup({}, { showTimedNotice });
        svc.showSessionSwitchNotice('A', { durationMs: 900 });
        svc.showSessionSwitchNotice('B');
        expect(showTimedNotice.mock.calls).toEqual([[i18n.L.loaded('A'), 900], [i18n.L.loaded('B'), 1200]]);
        expect(hide).toHaveBeenCalledTimes(1);
    });

    test('setSetting normalizes values from the key table', async () => {
        const { svc } = setup();
        await svc.setSetting('statusBarScrollThreshold', 'nonsense');
        await svc.setSetting('statusBarScrollPreset', '');
        await svc.setSetting('previewNext', 1);
        await svc.setSetting('menuBarNameColorDark', '#123456');
        expect(svc.data).toMatchObject({
            statusBarScrollThreshold: 30,
            statusBarScrollPreset: 'trackpad',
            previewNext: true,
            menuBarNameColorDark: '#123456',
        });
    });
});

describe('export and import one workspace', () => {
    test('round trip: a new session with the same layout and window size, not switched to', async () => {
        const { svc, persist } = setup();
        svc.data.sessions.b.windowBounds = { x: 1, y: 2, width: 900, height: 700 };
        svc.data.sessions.b.history = [{ savedAt: 1, layout: {} }];
        const file = svc.exportSession('b')!;
        expect(file.fileName).toBe('B.workspace.json');
        expect(file.content).not.toContain('history');

        expect(await svc.importSession(file.content)).toBe('B (2)');
        expect(await svc.importSession(file.content)).toBe('B (3)');
        const id = svc.data.sessionOrder[3];
        expect(id).not.toBe('b');
        expect(svc.data.sessions[id]).toMatchObject({
            id,
            name: 'B (2)',
            layout: { main: { b: true } },
            windowBounds: { x: 1, y: 2, width: 900, height: 700 },
        });
        expect(svc.data.activeSessionId).toBe('a');
        expect(persist).toHaveBeenCalledTimes(2);
    });

    test('an import joins the active group, like any new session', async () => {
        const { svc } = setup({ groups: { g: { id: 'g', name: 'G' } }, activeGroupId: 'g' });
        await svc.importSession(svc.exportSession('a')!.content);
        expect(svc.data.sessionGroups[svc.data.sessionOrder[3]]).toEqual(['g']);
    });

    test('rejects files that are not an export', async () => {
        const { svc, persist } = setup();
        const good = JSON.parse(svc.exportSession('a')!.content);
        const bad = [
            'not json',
            'null',
            '[]',
            '{}',
            JSON.stringify({ ...good, version: 2 }),
            JSON.stringify({ ...good, type: 'other' }),
            JSON.stringify({ ...good, workspace: { name: ' ', layout: { main: {} } } }),
            JSON.stringify({ ...good, workspace: { name: 'X', layout: {} } }),
        ];
        for (const content of bad) expect(await svc.importSession(content)).toBeNull();
        expect(svc.data.sessionOrder).toHaveLength(3);
        expect(persist).not.toHaveBeenCalled();
    });

    test('file names are safe, and a session with no layout is not exported', () => {
        const { svc } = setup();
        svc.data.sessions.a.name = '../a/b:c';
        expect(svc.exportSession('a')!.fileName).toBe('-a-b-c.workspace.json');
        svc.data.sessions.a.name = '...';
        expect(svc.exportSession('a')!.fileName).toBe('workspace.workspace.json');
        delete svc.data.sessions.a.layout;
        expect(svc.exportSession('a')).toBeNull();
    });
});
