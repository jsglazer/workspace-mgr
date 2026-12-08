// The single-workspace export file: a small JSON envelope around one session's
// saved layout (and pinned window size). Version history, ids, groups and
// settings are left out, so a file can be imported into any vault.
import { normalizeWindowBounds } from './window-bounds';
import type { Layout, Session, WindowBounds } from './types';

const FILE_TYPE = 'workspace-mgr/workspace';
const FILE_VERSION = 1;
export const WORKSPACE_FILE_SUFFIX = '.workspace.json';

export interface ImportedWorkspace {
    name: string;
    layout: Layout;
    windowBounds?: WindowBounds;
}

/** A file name safe on every platform Obsidian runs on. */
export function exportFileName(sessionName: string, suffix = WORKSPACE_FILE_SUFFIX): string {
    const safe = sessionName
        .replace(/[\\/:*?"<>|#^[\]\p{Cc}]/gu, '-')
        .replace(/^[.\s]+|[.\s]+$/g, '')
        .slice(0, 100);
    return (safe || 'workspace') + suffix;
}

export function serializeWorkspace(session: Session): string {
    const { name, layout, windowBounds } = session;
    return JSON.stringify({ type: FILE_TYPE, version: FILE_VERSION, workspace: { name, layout, windowBounds } }, null, 2);
}

export function isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Parse JSON text (with or without a byte-order mark); undefined when it is not JSON. */
export function parseJson(content: string): unknown {
    try {
        return JSON.parse(content.replace(/^﻿/, ''));
    } catch {
        return undefined;
    }
}

/** Read an export file; null when it is not one this version understands. */
export function parseWorkspace(content: string): ImportedWorkspace | null {
    const file = parseJson(content);
    if (!isObject(file) || file.type !== FILE_TYPE || file.version !== FILE_VERSION) return null;
    const workspace = file.workspace;
    if (!isObject(workspace) || typeof workspace.name !== 'string') return null;
    const name = workspace.name.trim();
    // A layout without a main area would leave Obsidian with nothing to show.
    if (!name || !isObject(workspace.layout) || !isObject(workspace.layout.main)) return null;
    const windowBounds = normalizeWindowBounds(workspace.windowBounds);
    return { name, layout: workspace.layout, ...(windowBounds ? { windowBounds } : {}) };
}
