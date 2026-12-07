// What SessionService needs from its host. Every member is required, so a
// collaborator the shell forgets to wire is a compile error instead of a
// feature that silently does nothing.
import type { CommandLike, NamePromptOptions } from '../host';
import type { Layout, Session, WindowBounds } from '../types';

export interface SwitchOverlayDeps {
    /** False when the host has no switch overlay; preview-first commands then switch at once. */
    hasSwitchOverlay(): boolean;
    hideSwitchOverlay(): void;
    hideSearchOverlay(): void;
    showSwitchPreviewOverlay(ordered: Session[], index: number, viewGroupId?: string | null): void;
    showSwitchFeedbackOverlay(
        ordered: Session[],
        index: number,
        viewGroupId?: string | null,
        overlayOptions?: unknown,
    ): void;
}

/** For a host that renders no switch overlay (this plugin's shell). */
export const NO_SWITCH_OVERLAY: SwitchOverlayDeps = {
    hasSwitchOverlay: () => false,
    hideSwitchOverlay: () => {},
    hideSearchOverlay: () => {},
    showSwitchPreviewOverlay: () => {},
    showSwitchFeedbackOverlay: () => {},
};

export interface SessionServiceDeps extends SwitchOverlayDeps {
    persistData(): Promise<unknown>;
    updateStatusBar(): void;
    addCommand(command: CommandLike): void;
    removeCommand(id: string): void;
    /** Show a transient notification (wraps Obsidian's Notice in the shell). */
    notify(message: string): void;
    /** Like notify, but returns a handle so the next one can replace it. */
    showTimedNotice(message: string, durationMs: number): { hide(): void };
    getCurrentWorkspaceLayout(): Layout;
    /** Load a layout into the window; rejects (or throws) when it cannot. */
    changeWorkspaceLayout(layout: unknown): Promise<void> | unknown;
    /** Called after a saved layout has been loaded into the window. */
    onLayoutApplied(): void;
    /** True when a modal/overlay is blocking a switch (DOM check in the shell). */
    hasBlockingSwitchUi(): boolean;
    /** Open a name-prompt modal; must call exactly one of onSubmit/onSkip/onCancel. */
    promptSessionName(options: NamePromptOptions): void;
    /** Open the unsaved-switch confirmation; must call exactly one callback. */
    openUnsavedSwitchModal(
        message: string,
        onSave: () => void,
        onDiscard: () => void,
        onCancel: () => void,
    ): void;
    /** Resize/move the main window to a pinned size. */
    restoreWindowBounds(bounds: WindowBounds): void;
}
