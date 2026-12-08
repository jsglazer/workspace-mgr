// Renders a session context menu from the option set built by
// session-context-actions. Functionally equivalent to the reference plugin's
// session-context-menu.js (visual surface).
import { Menu } from 'obsidian';
import * as i18n from './i18n';
import type { Session } from './core/types';

interface MenuGroupsPlugin {
    getOrderedGroups?(): { id: string; name: string }[];
}

export interface SessionContextMenuOptions {
    plugin: MenuGroupsPlugin;
    session: Session;
    isActive?: boolean;
    event?: unknown;
    showSaveAs?: boolean;
    showSwitch?: boolean;
    showRemoveFromGroup?: boolean;
    showMoveToGroup?: boolean;
    showCustomizeClicks?: boolean;
    showManageLayouts?: boolean;
    onCustomizeClicks?: () => unknown;
    onManageLayouts?: () => unknown;
    onSave?: () => unknown;
    onReload?: () => unknown;
    onSaveAs?: () => unknown;
    onOverwriteWithCurrentLayout?: () => unknown;
    onSwitch?: () => unknown;
    onRename?: () => unknown;
    onDuplicate?: () => unknown;
    onDelete?: () => unknown;
    onRemoveFromGroup?: () => unknown;
    onMoveToGroup?: (groupId: string) => unknown;
    onVersionHistory?: () => unknown;
    onImportExport?: () => unknown;
    /** Present only where the window size can be pinned (desktop). */
    onPinWindowSize?: () => unknown;
    /** Present only when the session has a pinned window size. */
    onClearWindowSize?: () => unknown;
}

export function openSessionContextMenu(options: SessionContextMenuOptions): void {
    const L = i18n.L;
    const menu = new Menu();
    const item = (title: string, icon: string, onClick?: () => unknown): void => {
        if (!onClick) return;
        menu.addItem((m) => m.setTitle(title).setIcon(icon).onClick(() => void onClick()));
    };

    if (options.showSwitch && options.onSwitch) item(L.contextSwitchSession, 'arrow-right', options.onSwitch);
    item(L.contextSaveSession, 'save', options.onSave);
    item(L.contextReloadSession, 'refresh-cw', options.onReload);
    if (options.showSaveAs) item(L.cmdSaveAs, 'copy-plus', options.onSaveAs);
    item(L.contextSaveCurrentLayoutToThisSession, 'save-all', options.onOverwriteWithCurrentLayout);
    item(L.contextDuplicateSession, 'copy', options.onDuplicate);
    item(L.contextRenameSession, 'pencil', options.onRename);
    item(L.contextVersionHistory, 'history', options.onVersionHistory);
    item(L.importExport, 'arrow-left-right', options.onImportExport);
    item(L.contextPinWindowSize, 'app-window', options.onPinWindowSize);
    item(L.contextClearWindowSize, 'x-square', options.onClearWindowSize);

    if (options.showMoveToGroup && options.onMoveToGroup && options.plugin.getOrderedGroups) {
        menu.addSeparator();
        for (const group of options.plugin.getOrderedGroups()) {
            menu.addItem((m) =>
                m
                    .setTitle(group.name)
                    .setIcon('folder')
                    .onClick(() => void options.onMoveToGroup!(group.id)),
            );
        }
    }
    if (options.showRemoveFromGroup) item(L.groupRemoveFromGroup, 'folder-minus', options.onRemoveFromGroup);

    if (options.showCustomizeClicks) {
        menu.addSeparator();
        item(L.contextCustomizeClicks, 'mouse-pointer-click', options.onCustomizeClicks);
    }

    menu.addSeparator();
    item(L.contextDeleteSession, 'trash', options.onDelete);

    if (options.showManageLayouts && options.onManageLayouts) {
        menu.addSeparator();
        item(L.modalTitle, 'list', options.onManageLayouts);
    }

    const evt = options.event as MouseEvent | undefined;
    if (evt && typeof (evt as MouseEvent).clientX === 'number') menu.showAtMouseEvent(evt);
    else menu.showAtPosition({ x: 0, y: 0 });
}
