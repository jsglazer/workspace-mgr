// The "workspace settings" export file: every workspace and group plus the
// plugin's settings and ribbon lock, in a JSON envelope. Version history and
// deletion records stay behind. Parsing trusts nothing: the file may have been
// edited by hand.
import { DEFAULT_DATA, SETTINGS_KEYS } from './default-data';
import { normalizeRibbonLock, type RibbonLock } from './ribbon-lock';
import { buildSyncedSessionPayload, mergeOrder, mergeOrderWithWinner } from './sync';
import { isSafeSessionId } from './utils';
import { normalizeWindowBounds } from './window-bounds';
import { isObject, parseJson } from './workspace-file';
import type { Group, Session, SessionData } from './types';

const FILE_TYPE = 'workspace-mgr/settings';
const FILE_VERSION = 1;
/** The `groupOrder` id that stands for the Ungrouped block. */
const UNGROUPED_ORDER_ID = '__all__';
export const SETTINGS_FILE_SUFFIX = '.workspace-settings.json';

export interface ImportedSettings {
    settings: Record<string, unknown>;
    /** At least one; every id in `sessionOrder` is in here and the other way round. */
    sessions: Record<string, Session>;
    sessionOrder: string[];
    groups: Record<string, Group>;
    groupOrder: string[];
    sessionGroups: Record<string, string[]>;
    activeSessionId: string;
    activeGroupId: string | null;
    ribbonLock: RibbonLock | null;
}

export function serializeSettings(data: SessionData): string {
    const settings: Record<string, unknown> = {};
    for (const key of SETTINGS_KEYS) settings[key] = data[key];
    const { deletedSessions: _deleted, ...workspaces } = buildSyncedSessionPayload(data);
    return JSON.stringify({ type: FILE_TYPE, version: FILE_VERSION, settings, workspaces }, null, 2);
}

/** True when `value` has the same kind of type as the setting's default. */
function isSettingValue(key: string, value: unknown): boolean {
    const fallback = DEFAULT_DATA[key];
    if (fallback === null) return value === null || isObject(value);
    if (isObject(fallback)) return isObject(value);
    return typeof value === typeof fallback && Array.isArray(value) === Array.isArray(fallback);
}

const hasOwn = (map: object, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key);
const asObject = (value: unknown): Record<string, unknown> => (isObject(value) ? value : {});
const asIds = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
const asName = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Read an export file; null when it is not one this version understands. */
export function parseSettingsFile(content: string): ImportedSettings | null {
    const file = parseJson(content);
    if (!isObject(file) || file.type !== FILE_TYPE || file.version !== FILE_VERSION || !isObject(file.workspaces)) return null;
    const raw = file.workspaces;

    const rawSettings = asObject(file.settings);
    const settings: Record<string, unknown> = {};
    for (const key of SETTINGS_KEYS) {
        if (isSettingValue(key, rawSettings[key])) settings[key] = rawSettings[key];
    }

    const sessions: Record<string, Session> = {};
    for (const [id, value] of Object.entries(asObject(raw.sessions))) {
        const source = asObject(value);
        const name = asName(source.name);
        if (!isSafeSessionId(id) || !name) return null;
        const session: Session = { id, name };
        // A layout without a main area would leave Obsidian with nothing to show.
        if (isObject(source.layout) && isObject(source.layout.main)) session.layout = source.layout;
        if (source.isDefault === true) session.isDefault = true;
        const windowBounds = normalizeWindowBounds(source.windowBounds);
        if (windowBounds) session.windowBounds = windowBounds;
        sessions[id] = session;
    }
    const sessionOrder = mergeOrder(asIds(raw.sessionOrder).filter((id) => hasOwn(sessions, id)), [], sessions);
    if (sessionOrder.length === 0) return null;

    const groups: Record<string, Group> = {};
    for (const [id, value] of Object.entries(asObject(raw.groups))) {
        const name = asName(asObject(value).name);
        if (isSafeSessionId(id) && name) groups[id] = { id, name };
    }
    const isGroup = (id: unknown): id is string => typeof id === 'string' && hasOwn(groups, id);
    const groupOrder = mergeOrderWithWinner(
        asIds(raw.groupOrder).filter((id) => id === UNGROUPED_ORDER_ID || isGroup(id)),
        [],
        groups,
        [UNGROUPED_ORDER_ID],
    );
    const rawMemberships = asObject(raw.sessionGroups);
    const sessionGroups: Record<string, string[]> = {};
    for (const id of sessionOrder) {
        const ids = asIds(rawMemberships[id]).filter(isGroup);
        if (ids.length > 0) sessionGroups[id] = ids;
    }

    const active = raw.activeSessionId;
    return {
        settings,
        sessions,
        sessionOrder,
        groups,
        groupOrder,
        sessionGroups,
        activeSessionId: typeof active === 'string' && hasOwn(sessions, active) ? active : sessionOrder[0],
        activeGroupId: isGroup(raw.activeGroupId) ? raw.activeGroupId : null,
        ribbonLock: normalizeRibbonLock(raw.ribbonLock),
    };
}
