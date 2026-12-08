import { App, Modal, Setting } from 'obsidian';
import * as i18n from '../i18n';
import type { Session } from '../core/types';

interface ImportExportPlugin {
    getAllSessions(): Session[];
    getActiveSession(): Session | null;
    exportSettings(): Promise<void>;
    exportWorkspace(sessionId: string): Promise<void>;
    importSettings(onImported: () => void): void;
    importWorkspace(onImported: () => void): void;
}

export interface ImportExportOptions {
    /** The workspace preselected for export; the active one by default. */
    sessionId?: string;
    /** Refresh whatever opened the popup after an import. */
    onImported?: () => void;
}

/** The one place for exporting and importing, opened from every menu, command and setting. */
export default class ImportExportModal extends Modal {
    constructor(
        app: App,
        private plugin: ImportExportPlugin,
        private options: ImportExportOptions = {},
    ) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText(i18n.L.importExport);
        this.render();
    }

    private render(): void {
        const L = i18n.L;
        const { contentEl, plugin } = this;
        contentEl.empty();

        const sessions = plugin.getAllSessions();
        const preferred = [this.options.sessionId, plugin.getActiveSession()?.id].find((id) => sessions.some((s) => s.id === id));
        let exportId = preferred || sessions[0]?.id || '';
        const onImported = (): void => {
            if (this.contentEl.isConnected) this.render();
            this.options.onImported?.();
        };

        new Setting(contentEl)
            .setName(L.exportSettings)
            .setDesc(L.exportSettingsDesc)
            .addButton((b) => b.setButtonText(L.settingsExportSessionsBtn).onClick(() => void plugin.exportSettings()));
        new Setting(contentEl)
            .setName(L.exportWorkspace)
            .setDesc(L.exportWorkspaceDesc)
            .addDropdown((d) => {
                for (const s of sessions) d.addOption(s.id, s.name);
                d.setValue(exportId).onChange((v) => {
                    exportId = v;
                });
            })
            .addButton((b) => b.setButtonText(L.settingsExportSessionsBtn).onClick(() => void plugin.exportWorkspace(exportId)));
        new Setting(contentEl)
            .setName(L.importSettings)
            .setDesc(L.importSettingsDesc)
            .addButton((b) => b.setButtonText(L.importWorkspaceBtn).onClick(() => plugin.importSettings(onImported)));
        new Setting(contentEl)
            .setName(L.importWorkspace)
            .setDesc(L.importWorkspaceDesc)
            .addButton((b) => b.setButtonText(L.importWorkspaceBtn).onClick(() => plugin.importWorkspace(onImported)));
    }

    onClose(): void {
        this.contentEl.empty();
    }
}
