import { App, Modal } from 'obsidian';
import * as i18n from '../i18n';

/** Asks how to import a workspace settings file; closing it any other way imports nothing. */
export default class ImportModeModal extends Modal {
    constructor(
        app: App,
        private fileName: string,
        private workspaceCount: number,
        private onMerge: () => void,
        private onReplace: () => void,
    ) {
        super(app);
    }

    onOpen(): void {
        const L = i18n.L;
        const { contentEl } = this;
        this.titleEl.setText(L.importSettings);
        contentEl.createEl('p', { text: L.settingsImportFound(this.fileName, this.workspaceCount) });
        contentEl.createEl('p', { text: L.settingsImportMergeDesc });
        contentEl.createEl('p', { text: L.settingsImportReplaceDesc });
        const buttons = contentEl.createDiv({ cls: 'wsmgr-confirm-buttons' });
        const add = (text: string, cls: string, onClick?: () => void): void => {
            buttons.createEl('button', { text, cls }).addEventListener('click', () => {
                this.close();
                onClick?.();
            });
        };
        add(L.cancel, '');
        add(L.settingsImportReplace, 'mod-warning', this.onReplace);
        add(L.settingsImportMerge, 'mod-cta', this.onMerge);
    }

    onClose(): void {
        this.contentEl.empty();
    }
}
