import { describe, test, expect, beforeAll, afterEach, vi } from 'vitest';
import * as i18n from '../src/i18n';
import { parseSettingsFile } from '../src/core/settings-file';
import type { SessionServiceDeps } from '../src/core/session-service';
import type { AppLike } from '../src/core/host';
import type { Layout, SessionData } from '../src/core/types';
import { DEFAULT_DATA } from '../src/core/default-data';
import { makePersistenceService, makeSessionService } from './helpers/services';

// Update019: exporting and importing every workspace, group and setting.
beforeAll(() => {
    i18n.resolveLocale('en');
});
afterEach(() => {
    vi.restoreAllMocks();
    i18n.resolveLocale('en');
});

function setup(ids: string[], data: Partial<SessionData> = {}, deps: Partial<SessionServiceDeps> = {}) {
    const loads: unknown[] = [];
    const notices: string[] = [];
    const svc = makeSessionService({
        notify: (m) => notices.push(m),
        getCurrentWorkspaceLayout: () => ({ main: { live: true } }) as Layout,
        changeWorkspaceLayout: (layout) => {
            loads.push(layout);
            return Promise.resolve();
        },
        ...deps,
    });
    svc.app = { workspace: {} } as unknown as AppLike;
    svc.data = {
        ...structuredClone(DEFAULT_DATA),
        language: 'en',
        versionHistoryEnabled: false,
        activeSessionId: ids[0],
        sessions: Object.fromEntries(
            ids.map((id) => [id, { id, name: id.toUpperCase(), layout: { main: { [id]: true } }, modified: 1 }]),
        ),
        sessionOrder: ids.slice(),
        ...data,
    };
    return { svc, loads, notices };
}

function source() {
    const { svc } = setup(['a', 'b'], {
        groups: { g: { id: 'g', name: 'Work' } },
        groupOrder: ['g', '__all__'],
        sessionGroups: { b: ['g'] },
        activeSessionId: 'b',
        deletedSessions: { z: Date.now() },
        statusBarNameColorLight: '#123456',
        ribbonLock: { enabled: true, hiddenItems: { one: false, two: true }, modified: 5 },
    });
    svc.data.sessions.a.isDefault = true;
    svc.data.sessions.b.windowBounds = { x: 1, y: 2, width: 900, height: 700 };
    svc.data.sessions.b.history = [{ savedAt: 1, layout: { main: {} } }];
    return svc.exportSettings('My: Vault');
}
const parsed = () => parseSettingsFile(source().content)!;

describe('workspace settings file', () => {
    test('holds everything except version history and deletion records', () => {
        const file = source();
        expect(file.fileName).toBe('My- Vault.workspace-settings.json');
        const json = JSON.parse(file.content);
        expect(json.workspaces).not.toHaveProperty('deletedSessions');
        expect(json.workspaces.sessions.b).not.toHaveProperty('history');
        const imported = parsed();
        expect(imported).toMatchObject({
            sessionOrder: ['a', 'b'],
            groupOrder: ['g', '__all__'],
            sessionGroups: { b: ['g'] },
            activeSessionId: 'b',
            ribbonLock: { enabled: true, hiddenItems: { one: false, two: true } },
        });
        expect(imported.settings.statusBarNameColorLight).toBe('#123456');
    });

    test('rejects other files, including a single-workspace export, and vice versa', async () => {
        const { svc } = setup(['a']);
        const good = JSON.parse(source().content);
        const bad = [
            'not json',
            'null',
            '{}',
            svc.exportSession('a')!.content,
            JSON.stringify({ ...good, version: 2 }),
            JSON.stringify({ ...good, workspaces: { sessions: {} } }),
            JSON.stringify({ ...good, workspaces: { sessions: { '../x': { name: 'X' } } } }),
        ];
        for (const content of bad) expect(parseSettingsFile(content)).toBeNull();
        expect(await svc.importSession(source().content)).toBeNull();
    });

    test('drops hand-edited junk', () => {
        const good = JSON.parse(source().content);
        good.settings = { language: 5, previewNext: 'yes', statusBarActions: [], unknown: 1, restoreSidebars: false };
        good.workspaces.sessionOrder = ['constructor', 'b', 'b', 7];
        good.workspaces.sessions.a.layout = { 'left-ribbon': {} };
        good.workspaces.sessionGroups = { b: ['constructor', 'g'], a: 'g' };
        const imported = parseSettingsFile(JSON.stringify(good))!;
        expect(imported.settings).toEqual({ restoreSidebars: false });
        expect(imported.sessionOrder).toEqual(['b', 'a']);
        expect(imported.sessions.a.layout).toBeUndefined();
        expect(imported.sessionGroups).toEqual({ b: ['g'] });
    });
});

describe('merge', () => {
    test('adds workspaces under new ids and keeps everything that was there', async () => {
        const { svc, loads } = setup(['b', 'c'], { groups: { w: { id: 'w', name: 'Work' } }, groupOrder: ['w'] });
        expect(await svc.mergeSettings(parsed())).toBe(2);
        expect(svc.getOrderedSessionsUnfiltered().map((s) => s.name)).toEqual(['B', 'C', 'A', 'B (2)']);
        const id = svc.data.sessionOrder[3];
        expect(id).not.toBe('b');
        expect(svc.data.sessions[id].windowBounds).toEqual({ x: 1, y: 2, width: 900, height: 700 });
        expect(svc.data.groupOrder).toEqual(['w']);
        expect(svc.data.sessionGroups[id]).toEqual(['w']);
        expect(svc.data).toMatchObject({ activeSessionId: 'b', statusBarNameColorLight: '' });
        expect(svc.data.ribbonLock).toBeUndefined();
        expect(loads).toEqual([]);
    });

    test('creates the groups the vault does not have', async () => {
        const { svc } = setup(['c']);
        await svc.mergeSettings(parsed());
        expect(Object.values(svc.data.groups).map((g) => g.name)).toEqual(['Work']);
        expect(svc.data.sessionGroups[svc.data.sessionOrder[2]]).toEqual(svc.data.groupOrder);
    });
});

describe('replace', () => {
    test('matches the file, loads its active workspace, and survives a Sync merge', async () => {
        const { svc, loads } = setup(['b', 'c'], {
            versionHistoryEnabled: true,
            unsavedHighlightColorDark: '#ffffff',
            deletedSessions: { a: Date.now() + 5000 },
        });
        svc.data.sessions.b.layout = { main: { old: true } };
        const peer = structuredClone(svc.data);
        peer.deletedSessions = {};
        expect(await svc.replaceWithSettings(parsed())).toBe(true);

        expect(loads).toEqual([{ main: { b: true } }]);
        expect(svc.data).toMatchObject({
            activeSessionId: 'b',
            sessionOrder: ['a', 'b'],
            groupOrder: ['g', '__all__'],
            sessionGroups: { b: ['g'] },
            statusBarNameColorLight: '#123456',
            unsavedHighlightColorDark: '',
            versionHistoryEnabled: false,
        });
        // The layout it replaced can still be restored.
        expect(svc.data.sessions.b.history![0].layout).toEqual({ main: { old: true } });

        const persistence = makePersistenceService();
        persistence.data = svc.data;
        const merged = persistence.mergeExternalSessionDataForWrite(peer);
        expect(merged.sessionOrder).toEqual(['a', 'b']);
        expect(merged.sessions.b.layout).toEqual({ main: { b: true } });
        svc.dispose();
    });

    test('switches off a ribbon lock the file does not have', async () => {
        const { svc } = setup(['b'], { ribbonLock: { enabled: true, hiddenItems: { x: true }, modified: 1 } });
        await svc.replaceWithSettings({ ...parsed(), ribbonLock: null });
        expect(svc.isRibbonLocked()).toBe(false);
        expect(svc.data.ribbonLock!.modified).toBeGreaterThan(1);
    });

    test('changes nothing when the active workspace cannot be loaded', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { svc, notices } = setup(['b', 'c'], {}, { changeWorkspaceLayout: () => Promise.reject(new Error('bad')) });
        const before = structuredClone(svc.data);
        expect(await svc.replaceWithSettings(parsed())).toBe(false);
        expect(svc.data).toStrictEqual(before);
        expect(notices).toEqual([i18n.L.layoutLoadFailed('B')]);
    });

    test('is refused while a workspace is loading', async () => {
        const { svc } = setup(['b']);
        svc.isSwitchingSession = true;
        expect(await svc.replaceWithSettings(parsed())).toBe(false);
        expect(svc.data.sessionOrder).toEqual(['b']);
    });
});
