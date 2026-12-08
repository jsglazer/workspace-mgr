// Saving and picking export files. On desktop, Electron's save dialog
// is reached through @electron/remote (the same undocumented route as the window
// and menu-bar adapters); where that is unavailable (mobile), the file is written
// to the vault root instead. Picking uses a plain file input, which works on
// every platform.
import type { App } from 'obsidian';

type SaveDialog = (options: {
    defaultPath: string;
    filters: { name: string; extensions: string[] }[];
}) => Promise<{ canceled: boolean; filePath?: string }>;

function resolveSaveDialog(): SaveDialog | null {
    for (const moduleName of ['@electron/remote', 'electron']) {
        try {
            const mod = require(moduleName) as Record<string, unknown>;
            const remote = (mod.remote as Record<string, unknown> | undefined) || mod;
            const dialog = remote.dialog as { showSaveDialog?: SaveDialog } | undefined;
            if (dialog && typeof dialog.showSaveDialog === 'function') return (options) => dialog.showSaveDialog!(options);
        } catch {
            // Module unavailable in this context; try the next candidate.
        }
    }
    return null;
}

/** Save `content`, asking where when possible. Returns the path, or null if cancelled. */
export async function saveExportFile(app: App, fileName: string, content: string): Promise<string | null> {
    const showSaveDialog = resolveSaveDialog();
    if (showSaveDialog) {
        const result = await showSaveDialog({
            defaultPath: fileName,
            filters: [{ name: 'Workspace', extensions: ['json'] }],
        });
        if (result.canceled || !result.filePath) return null;
        const fs = require('fs') as { promises: { writeFile(path: string, data: string): Promise<void> } };
        await fs.promises.writeFile(result.filePath, content);
        return result.filePath;
    }
    // The number goes before the whole ".workspace.json" style suffix.
    const suffix = /\.[^.]+\.json$/.exec(fileName)?.[0] || '';
    const base = fileName.slice(0, fileName.length - suffix.length);
    let path = fileName;
    for (let n = 2; await app.vault.adapter.exists(path); n++) path = `${base} (${n})${suffix}`;
    await app.vault.adapter.write(path, content);
    return path;
}

/** Let the user pick a file; `onPick` is not called if they cancel. */
export function pickImportFile(onPick: (file: File) => void): void {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', () => {
        const file = input.files && input.files[0];
        if (file) onPick(file);
    });
    input.click();
}
