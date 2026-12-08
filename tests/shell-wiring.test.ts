import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

// Update018: loads the real plugin shell against a fake Obsidian, because the
// front-matter feature was once dead only in the shell (its collaborators were
// never wired) while every headless test passed.
const h = vi.hoisted(() => ({ notices: [] as string[] }));
vi.mock('obsidian', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    Notice: class {
        constructor(message: string) {
            h.notices.push(message);
        }
        hide(): void {}
    },
    Plugin: class {
        commands: Record<string, { callback?: () => void }> = {};
        registered: unknown[] = [];
        saved: unknown = null;
        app: unknown;
        manifest: unknown;
        constructor(app: unknown, manifest: unknown) {
            this.app = app;
            this.manifest = manifest;
        }
        loadData(): Promise<unknown> {
            return Promise.resolve((this.app as { savedData: unknown }).savedData);
        }
        saveData(data: unknown): Promise<void> {
            this.saved = data;
            return Promise.resolve();
        }
        registerEvent(ref: unknown): void {
            this.registered.push(ref);
        }
        registerDomEvent(): void {}
        registerInterval(): void {}
        addCommand(c: { id: string; callback?: () => void }): void {
            this.commands[c.id] = c;
        }
        removeCommand(id: string): void {
            delete this.commands[id];
        }
        addRibbonIcon(): void {}
        addSettingTab(): void {}
        addStatusBarItem() {
            const el = {
                addClass: () => {},
                removeClass: () => {},
                addEventListener: () => {},
                empty: vi.fn(),
                createSpan: () => ({}),
            };
            return el;
        }
    },
    Platform: { isPhone: true },
}));

import * as i18n from '../src/i18n';
import WorkspaceMgrPlugin from '../src/main';

type Handler = (arg?: unknown) => void;
type TestPlugin = WorkspaceMgrPlugin & {
    commands: Record<string, { callback: () => void }>;
    registered: { name: string }[];
    statusBarEl: { empty: ReturnType<typeof vi.fn> };
};

beforeEach(() => {
    vi.useFakeTimers();
    h.notices = [];
    vi.stubGlobal('window', {
        setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
        clearTimeout: (t: never) => clearTimeout(t),
        setInterval: () => 0,
    });
    vi.stubGlobal('document', {
        body: { classList: { contains: () => false } },
        documentElement: { style: { setProperty: () => {} } },
        querySelector: () => null,
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

async function loadPlugin() {
    const handlers: Record<string, Handler> = {};
    const leaves: unknown[] = [];
    const frontmatter: Record<string, Record<string, unknown>> = {};
    const files: Record<string, string> = {};
    const note = { path: 'Note.md', basename: 'Note', extension: 'md' };
    const state = { activeFile: note as unknown, activeLeafId: 'leaf1', finishLoad: null as (() => void) | null, hold: false };
    let layoutReady: () => void = () => {};
    const app = {
        savedData: {
            language: 'en',
            warnOnUnsavedSwitch: false,
            activeSessionId: 'a',
            sessions: {
                a: { id: 'a', name: 'A', modified: 1, layout: { main: { a: 1 } } },
                b: { id: 'b', name: 'B', modified: 1, layout: { main: { b: 1 } } },
            },
            sessionOrder: ['a', 'b'],
        },
        vault: {
            getName: () => 'Vault',
            adapter: {
                exists: (p: string) => Promise.resolve(p in files),
                read: (p: string) => Promise.resolve(files[p]),
                write: (p: string, text: string) => {
                    files[p] = text;
                    return Promise.resolve();
                },
                remove: () => Promise.resolve(),
                mkdir: () => Promise.resolve(),
            },
        },
        workspace: {
            on: (name: string, cb: Handler) => {
                handlers[name] = cb;
                return { name };
            },
            onLayoutReady: (cb: () => void) => {
                layoutReady = cb;
            },
            getLayout: () => ({ main: { live: 1 } }),
            changeLayout: () =>
                state.hold ? new Promise<void>((resolve) => (state.finishLoad = resolve)) : Promise.resolve(),
            getActiveFile: () => state.activeFile,
            get activeLeaf() {
                return { id: state.activeLeafId };
            },
            iterateAllLeaves: (cb: (leaf: unknown) => void) => leaves.forEach(cb),
        },
        metadataCache: { getFileCache: (f: { path: string }) => ({ frontmatter: frontmatter[f.path] }) },
        fileManager: {
            processFrontMatter: (f: { path: string }, mutate: (fm: Record<string, unknown>) => void) => {
                mutate((frontmatter[f.path] = frontmatter[f.path] || {}));
                return Promise.resolve();
            },
        },
    };
    const plugin = new WorkspaceMgrPlugin(app as never, { id: 'workspace-mgr', dir: 'dir' } as never) as TestPlugin;
    await plugin.onload();
    const ready = async (): Promise<void> => {
        layoutReady();
        await vi.advanceTimersByTimeAsync(5000);
    };
    return { plugin, handlers, leaves, frontmatter, files, note, state, ready };
}

describe('plugin shell', () => {
    test('the file-open listener is registered with the plugin, once the layout is ready', async () => {
        const { plugin, handlers, ready } = await loadPlugin();
        expect(handlers['file-open']).toBeUndefined();
        await ready();
        expect(plugin.registered.map((ref) => ref.name)).toContain('file-open');
        plugin.onunload();
    });

    test('opening a note with workspace-session switches the workspace', async () => {
        const { plugin, handlers, frontmatter, note, ready } = await loadPlugin();
        await ready();
        frontmatter['Note.md'] = { 'workspace-session': 'B' };
        handlers['file-open'](note);
        await vi.advanceTimersByTimeAsync(10);
        expect(plugin.data.activeSessionId).toBe('b');
        plugin.onunload();
    });

    test('file-open is ignored while a switch is running, and tabs it restored do not count as opened', async () => {
        const { plugin, handlers, frontmatter, leaves, note, state, ready } = await loadPlugin();
        await ready();
        frontmatter['Note.md'] = { 'workspace-session': 'A' };
        state.hold = true;
        void plugin.switchSession('b');
        await vi.advanceTimersByTimeAsync(10);
        handlers['file-open'](note);
        // The restored tab is deferred: it has a view state but no loaded file.
        leaves.push({ id: 'leaf1', view: {}, getViewState: () => ({ state: { file: 'Note.md' } }) });
        state.hold = false;
        state.finishLoad!();
        await vi.advanceTimersByTimeAsync(10);
        expect(plugin.data.activeSessionId).toBe('b');
        handlers['file-open'](note);
        await vi.advanceTimersByTimeAsync(10);
        expect(plugin.data.activeSessionId).toBe('b');
        plugin.onunload();
    });

    test('save-note-name-as-session creates the session and tags the note', async () => {
        const { plugin, frontmatter, ready } = await loadPlugin();
        await ready();
        plugin.commands['save-note-name-as-session'].callback();
        await vi.advanceTimersByTimeAsync(10);
        expect(plugin.session.getActiveSession()!.name).toBe('Note');
        expect(frontmatter['Note.md']).toEqual({ 'workspace-session': 'Note' });
        expect(h.notices).toEqual([i18n.L.savedCurrentNoteNameAsSession('Note')]);
        plugin.onunload();
    });

    test('a refused save shows the failure notice and leaves the note alone', async () => {
        const { plugin, frontmatter, ready } = await loadPlugin();
        await ready();
        plugin.session.isSwitchingSession = true;
        plugin.commands['save-note-name-as-session'].callback();
        await vi.advanceTimersByTimeAsync(10);
        expect(h.notices).toEqual([i18n.L.saveCurrentNoteNameAsSessionFailed]);
        expect(frontmatter['Note.md']).toBeUndefined();
        plugin.onunload();
    });

    test('a burst of layout events renders the status bar once', async () => {
        const { plugin, handlers, ready } = await loadPlugin();
        await ready();
        plugin.statusBarEl.empty.mockClear();
        for (let i = 0; i < 10; i++) handlers['layout-change']();
        handlers['active-leaf-change']();
        expect(plugin.statusBarEl.empty).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        expect(plugin.statusBarEl.empty).toHaveBeenCalledTimes(1);
        plugin.onunload();
    });

    test('unloading leaves no timers, even during startup', async () => {
        const { plugin, handlers } = await loadPlugin();
        void plugin.switchSession('b');
        handlers['layout-change']();
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        plugin.onunload();
        expect(vi.getTimerCount()).toBe(0);
        plugin.updateStatusBar();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('quitting waits for queued writes', async () => {
        const { plugin, handlers, ready } = await loadPlugin();
        await ready();
        const tasks: Promise<unknown>[] = [];
        void plugin.persistence.persistData();
        handlers.quit({ addPromise: (p: Promise<unknown>) => tasks.push(p) });
        await Promise.all(tasks);
        expect((plugin as unknown as { saved: object }).saved).toHaveProperty('sessions.a');
        plugin.onunload();
    });

    test('without a save dialog, an export goes to the vault root and never overwrites', async () => {
        const { plugin, files, ready } = await loadPlugin();
        await ready();
        await plugin.exportWorkspace('b');
        await plugin.exportWorkspace('b');
        expect(Object.keys(files).filter((p) => p.endsWith('.workspace.json'))).toEqual([
            'B.workspace.json',
            'B (2).workspace.json',
        ]);
        expect(h.notices).toEqual([
            i18n.L.workspaceExported('B', 'B.workspace.json'),
            i18n.L.workspaceExported('B', 'B (2).workspace.json'),
        ]);
        plugin.onunload();
    });

    test('workspace settings export to the vault root, named after the vault, and never overwrite', async () => {
        const { plugin, files, ready } = await loadPlugin();
        await ready();
        await plugin.exportSettings();
        await plugin.exportSettings();
        const paths = ['Vault.workspace-settings.json', 'Vault (2).workspace-settings.json'];
        expect(Object.keys(files).filter((p) => p.endsWith('.workspace-settings.json'))).toEqual(paths);
        expect(h.notices).toEqual(paths.map((p) => i18n.L.settingsExported(p)));
        plugin.onunload();
    });

    test('one Import-Export command replaces the separate export and import ones', async () => {
        const { plugin } = await loadPlugin();
        expect(plugin.commands).toHaveProperty('import-export');
        expect(Object.keys(plugin.commands).filter((id) => /^(export|import)-workspace$/.test(id))).toEqual([]);
        plugin.onunload();
    });
});
