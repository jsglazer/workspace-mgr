import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AppLike } from '../src/core/host';
import type { Session, SessionData } from '../src/core/types';
import { isSafeSessionId } from '../src/core/utils';
import { makePersistenceService } from './helpers/services';

// Regression tests for the 20261111 audit (Update018): persistence.
const DIR = '.obsidian/plugins/workspace-mgr';

beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    vi.restoreAllMocks();
});

function session(id: string): Session {
    return { id, name: id, modified: 1, layout: { main: { [id]: true } } };
}

function setup(files: Record<string, string> = {}) {
    const notices: string[] = [];
    const saveSettings = vi.fn(() => Promise.resolve());
    const svc = makePersistenceService({ notify: (m) => notices.push(m), saveSettings });
    svc.manifest = { id: 'workspace-mgr', dir: DIR };
    svc.data = {
        activeSessionId: 'a',
        sessions: { a: session('a'), b: session('b') },
        sessionOrder: ['a', 'b'],
        sessionGroups: {},
        groups: {},
        groupOrder: [],
        activeGroupId: null,
    } as unknown as SessionData;
    const state = { written: { ...files } as Record<string, string>, writes: [] as string[], failOn: null as RegExp | null };
    const has = (p: string) => Object.prototype.hasOwnProperty.call(state.written, p);
    svc.app = {
        vault: {
            adapter: {
                exists: (p: string) => Promise.resolve(has(p)),
                read: (p: string) => Promise.resolve(state.written[p]),
                write: (p: string, text: string) => {
                    if (state.failOn && state.failOn.test(p)) return Promise.reject(new Error('disk full'));
                    state.writes.push(p);
                    state.written[p] = text;
                    return Promise.resolve();
                },
                remove: (p: string) => {
                    delete state.written[p];
                    return Promise.resolve();
                },
                stat: (p: string) => Promise.resolve(has(p) ? { mtime: 100 } : null),
                mkdir: () => Promise.resolve(),
                list: (dir: string) =>
                    Promise.resolve({
                        files: Object.keys(state.written).filter((p) => p.startsWith(dir + '/')),
                        folders: [],
                    }),
            },
        },
    } as unknown as AppLike;
    const mirrorWrites = () => state.writes.filter((p) => /sessions\/[^/]+\.json$/.test(p) && !/index/.test(p));
    return { svc, state, notices, saveSettings, mirrorWrites };
}

describe('session ids', () => {
    test('only ids that are safe as a file name are accepted', () => {
        for (const id of ['a', 'mhx3k2abc123', 'new-session']) expect(isSafeSessionId(id)).toBe(true);
        for (const id of ['', '../x', 'a/b', 'a\\b', 'a.b', '__proto__', 'constructor', 'index', 'Index', 5, null]) {
            expect(isSafeSessionId(id)).toBe(false);
        }
    });

    test('unsafe ids from data.json and from mirror files are ignored on load', async () => {
        const { svc } = setup({
            [`${DIR}/sessions/index.json`]: JSON.stringify({ sessions: { a: session('a') }, sessionOrder: ['a'] }),
            [`${DIR}/sessions/evil.json`]: JSON.stringify(session('../../evil')),
        });
        const stored = await svc.loadSessionDataFromStorage();
        expect(Object.keys(stored!.sessions)).toEqual(['a']);

        const loaded = await svc.buildInitialData({
            sessions: { a: session('a'), '../../x': session('../../x') },
            sessionOrder: ['../../x', 'a'],
            activeSessionId: '../../x',
        } as Partial<SessionData>);
        expect(Object.keys(loaded.sessions)).toEqual(['a']);
        expect(loaded.sessionOrder).toEqual(['a']);
        expect(loaded.activeSessionId).toBe('a');
    });
});

describe('mirror files', () => {
    test('only changed or missing session files are written', async () => {
        const { svc, state, mirrorWrites } = setup();
        await svc.persistData();
        expect(mirrorWrites()).toEqual([`${DIR}/sessions/a.json`, `${DIR}/sessions/b.json`]);

        state.writes = [];
        svc.data.sessions.b.name = 'renamed';
        await svc.persistData();
        expect(mirrorWrites()).toEqual([`${DIR}/sessions/b.json`]);

        state.writes = [];
        delete state.written[`${DIR}/sessions/a.json`];
        await svc.persistData();
        expect(mirrorWrites()).toEqual([`${DIR}/sessions/a.json`]);
    });

    test('one failing file is reported once, retried, and does not stop the rest or data.json', async () => {
        const { svc, state, notices, saveSettings } = setup();
        state.failOn = /sessions\/a\.json$/;
        await svc.persistData();
        await svc.persistData();
        expect(state.written[`${DIR}/sessions/b.json`]).toBeDefined();
        expect(saveSettings).toHaveBeenCalledTimes(2);
        expect(notices).toHaveLength(1);
        expect(console.error).toHaveBeenCalledTimes(2);

        state.failOn = null;
        await svc.persistData();
        expect(state.written[`${DIR}/sessions/a.json`]).toBeDefined();
    });

    test('data.json is still saved when the mirror index cannot be written', async () => {
        const { svc, state, notices, saveSettings } = setup();
        state.failOn = /index/;
        await svc.persistData();
        expect(saveSettings).toHaveBeenCalledTimes(1);
        expect(notices).toHaveLength(1);
    });
});

describe('rotation backup', () => {
    test('a failed backup is reported and does not count as done', async () => {
        const gen = (n: number) => `${DIR}/backups/sessions.${n}.json`;
        const { svc, state, notices } = setup({ [gen(1)]: 'one', [gen(2)]: 'two', [gen(3)]: 'three' });
        state.failOn = /backups\/sessions\.1/;
        await svc.persistData();
        await svc.persistData();
        expect([1, 2, 3].map((n) => state.written[gen(n)])).toEqual(['one', 'two', 'three']);
        expect(svc._lastRotationBackupAt).toBe(0);
        expect(notices).toHaveLength(1);

        state.failOn = null;
        await svc.persistData();
        expect(svc._lastRotationBackupAt).toBeGreaterThan(0);
        expect(state.written[gen(1)]).toContain('_wppSavedAt');
        expect([2, 3].map((n) => state.written[gen(n)])).toEqual(['one', 'two']);
    });
});

test('flushPendingPersistence waits for every queued write', async () => {
    const { svc, saveSettings } = setup();
    void svc.persistData().then(() => svc.persistData());
    void svc.persistData();
    await svc.flushPendingPersistence();
    expect(saveSettings).toHaveBeenCalledTimes(3);
});
