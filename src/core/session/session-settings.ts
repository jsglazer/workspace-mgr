// Settings state, the ribbon sync/lock data, and pinned window sizes.
import * as i18n from '../../i18n';
import { DEFAULT_DATA } from '../default-data';
import * as layoutUtils from '../layout-utils';
import { cloneHiddenItems, type RibbonHiddenItems } from '../ribbon-lock';
import { normalizeWindowBounds, normalizeWindowRestoreMode, type WindowRestoreMode } from '../window-bounds';
import type { Layout, WindowBounds } from '../types';
import { SessionGroups } from './session-groups';

const bool = (value: unknown): boolean => !!value;
const color = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOr = (fallback: string) => (value: unknown): string => (value as string) || fallback;
const numberOr = (fallback: number) => (value: unknown): number => Number(value) || fallback;

/** Every plain setting and how its value is normalized; write one with `setSetting`. */
const SETTINGS = {
    warnOnUnsavedSwitch: bool,
    highlightUnsavedSessionChanges: bool,
    confirmQuickActions: bool,
    confirmDeleteByHotkey: bool,
    restoreSidebars: bool,
    macMenuBarEnabled: bool,
    showActiveSwitchCommand: bool,
    numberedSwitchCommands: bool,
    previewNext: bool,
    previewPrevious: bool,
    showFilterInput: bool,
    versionHistoryEnabled: bool,
    versionHistoryConfirmRestore: bool,
    versionHistorySnapshotInterval: (value: unknown): number => parseInt(String(value), 10),
    overlayDefaultFocus: textOr('current-session'),
    statusBarModScrollSwitch: bool,
    statusBarScrollInvert: bool,
    statusBarScrollPreset: textOr('trackpad'),
    statusBarScrollModifierMode: textOr('none'),
    statusBarScrollThreshold: numberOr(30),
    statusBarScrollCooldownMs: numberOr(500),
    statusBarScrollResetMs: numberOr(250),
    // Colours are one value per theme; empty means the theme (or system) default.
    statusBarNameColorLight: color,
    statusBarNameColorDark: color,
    menuBarNameColorLight: color,
    menuBarNameColorDark: color,
    unsavedHighlightColorLight: color,
    unsavedHighlightColorDark: color,
};

export type SettingKey = keyof typeof SETTINGS;

export abstract class SessionSettings extends SessionGroups {
    /** What else must happen when a setting changes. */
    private readonly settingEffects: Partial<Record<SettingKey, () => void>> = {
        highlightUnsavedSessionChanges: () => this.updateStatusBar(),
        numberedSwitchCommands: () => this.syncSessionCommands(),
        versionHistoryEnabled: () => {
            if (this.data.versionHistoryEnabled) this.startHistorySnapshotTimer();
            else this.stopHistorySnapshotTimer();
        },
        versionHistorySnapshotInterval: () => this.startHistorySnapshotTimer(),
    };

    setSetting(key: SettingKey, value: boolean | string | number, options?: { persist?: boolean }): Promise<unknown> {
        (this.data as Record<string, unknown>)[key] = SETTINGS[key](value);
        this.settingEffects[key]?.();
        return this.persistIfNeeded(options);
    }

    getRibbonHiddenItems(sessionId: string): Record<string, boolean> | null {
        const session = this.data.sessions[sessionId];
        const ribbon = session?.layout?.['left-ribbon'] as { hiddenItems?: Record<string, boolean> } | undefined;
        return ribbon && ribbon.hiddenItems ? { ...ribbon.hiddenItems } : null;
    }

    /**
     * Replicate `sourceSessionId`'s ribbon visibility onto every other
     * existing session, and remember it as the canonical snapshot new
     * sessions pick up when `ribbonSyncToFutureSessions` is enabled.
     */
    syncRibbonFromSession(sourceSessionId: string): Promise<boolean> {
        const hiddenItems = this.getRibbonHiddenItems(sourceSessionId);
        if (!hiddenItems) return Promise.resolve(false);

        for (const id of Object.keys(this.data.sessions)) {
            if (id === sourceSessionId) continue;
            const session = this.data.sessions[id];
            const layout: Layout = session.layout ? layoutUtils.cloneLayout(session.layout) : {};
            layout['left-ribbon'] = { hiddenItems: { ...hiddenItems } };
            session.layout = layout;
            session.modified = Date.now();
        }

        this.data.syncedRibbonHiddenItems = { ...hiddenItems };
        return this.persistData().then(() => true);
    }

    setRibbonSyncToFutureSessions(enabled: boolean): Promise<boolean> {
        this.data.ribbonSyncToFutureSessions = enabled;
        return this.persistData().then(() => true);
    }

    /** Stamp the canonical synced ribbon state onto a brand-new session's layout, if enabled. */
    protected applyRibbonSyncToNewLayout(layout: Layout): Layout;
    protected applyRibbonSyncToNewLayout(layout: Layout | null | undefined): Layout | null | undefined;
    protected applyRibbonSyncToNewLayout(layout: Layout | null | undefined): Layout | null | undefined {
        if (!this.data.ribbonSyncToFutureSessions || !this.data.syncedRibbonHiddenItems) return layout;
        const next: Layout = layout ? layoutUtils.cloneLayout(layout) : {};
        next['left-ribbon'] = { hiddenItems: { ...this.data.syncedRibbonHiddenItems } };
        return next;
    }

    /** Lock (or re-pin while locked) to `hiddenItems`, the live ribbon in order. */
    lockRibbon(hiddenItems: RibbonHiddenItems): Promise<boolean> {
        const pinned = cloneHiddenItems(hiddenItems);
        if (Object.keys(pinned).length === 0) return Promise.resolve(false);
        this.data.ribbonLock = { enabled: true, hiddenItems: pinned, modified: Date.now() };
        // A fresh pin covers every live item, so nothing is "new" any more.
        this.data.ribbonLockAnnouncedIds = [];
        this.updateStatusBar();
        return this.persistData().then(() => true);
    }

    unlockRibbon(): Promise<boolean> {
        const lock = this.getRibbonLock();
        if (!lock || !lock.enabled) return Promise.resolve(false);
        this.data.ribbonLock = { enabled: false, hiddenItems: lock.hiddenItems, modified: Date.now() };
        this.updateStatusBar();
        return this.persistData().then(() => true);
    }

    isRibbonLockUnknownHidden(): boolean {
        return this.data.ribbonLockUnknownItems !== 'shown';
    }

    setRibbonLockUnknownItems(value: string, options?: { persist?: boolean }): Promise<unknown> {
        this.data.ribbonLockUnknownItems = value === 'shown' ? 'shown' : 'hidden';
        return this.persistIfNeeded(options);
    }

    /** Of `ids`, the ones not yet announced; records them as announced. */
    takeUnannouncedRibbonIds(ids: string[]): string[] {
        const announced = Array.isArray(this.data.ribbonLockAnnouncedIds) ? this.data.ribbonLockAnnouncedIds : [];
        const fresh = ids.filter((id) => announced.indexOf(id) === -1);
        if (fresh.length === 0) return [];
        this.data.ribbonLockAnnouncedIds = announced.concat(fresh);
        void this.persistData();
        return fresh;
    }

    getWindowRestoreMode(): WindowRestoreMode {
        return normalizeWindowRestoreMode(this.data.windowRestoreMode);
    }

    setWindowRestoreMode(value: string, options?: { persist?: boolean }): Promise<unknown> {
        this.data.windowRestoreMode = normalizeWindowRestoreMode(value);
        return this.persistIfNeeded(options);
    }

    pinWindowBounds(sessionId: string, bounds: WindowBounds): Promise<boolean> {
        const session = this.data.sessions[sessionId];
        const clean = normalizeWindowBounds(bounds);
        if (!session || !clean) return Promise.resolve(false);
        session.windowBounds = clean;
        // Stamped so the change wins a Sync merge like any other session edit.
        session.modified = Date.now();
        return this.persistData().then(() => true);
    }

    clearWindowBounds(sessionId: string): Promise<boolean> {
        const session = this.data.sessions[sessionId];
        if (!session || !session.windowBounds) return Promise.resolve(false);
        delete session.windowBounds;
        session.modified = Date.now();
        return this.persistData().then(() => true);
    }

    setLanguageSetting(value: string, options?: { persist?: boolean }): Promise<unknown> {
        this.data.language = value || 'auto';
        i18n.resolveLocale(this.data.language as string);
        return this.persistIfNeeded(options);
    }

    setStatusBarAction(slotKey: string, actionId: string, options?: { persist?: boolean }): Promise<unknown> {
        if (!this.data.statusBarActions) {
            this.data.statusBarActions = Object.assign({}, DEFAULT_DATA.statusBarActions);
        }
        this.data.statusBarActions[slotKey] = actionId;
        return this.persistIfNeeded(options);
    }
}
