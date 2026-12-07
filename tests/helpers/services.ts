// Services built with inert collaborators, for tests that override only what
// they need. The shell gets no such defaults: its dependencies are all required.
import { SessionService, type SessionServiceDeps } from '../../src/core/session-service';
import { PersistenceService, type PersistenceDeps } from '../../src/core/persistence-service';
import { FrontmatterController, type FrontmatterDeps } from '../../src/frontmatter';
import type { Layout } from '../../src/core/types';

export function makeSessionService(overrides: Partial<SessionServiceDeps> = {}): SessionService {
    const svc: SessionService = new SessionService({
        hasSwitchOverlay: () => true,
        hideSwitchOverlay: () => {},
        hideSearchOverlay: () => {},
        showSwitchPreviewOverlay: () => {},
        showSwitchFeedbackOverlay: () => {},
        persistData: () => Promise.resolve(),
        updateStatusBar: () => {},
        addCommand: () => {},
        removeCommand: () => {},
        notify: () => {},
        showTimedNotice: () => ({ hide: () => {} }),
        getCurrentWorkspaceLayout: () => (svc.app.workspace.getLayout as () => Layout)(),
        changeWorkspaceLayout: (layout) => svc.app.workspace.changeLayout(layout),
        onLayoutApplied: () => {},
        hasBlockingSwitchUi: () => false,
        promptSessionName: () => {},
        openUnsavedSwitchModal: (_message, _onSave, onDiscard) => onDiscard(),
        restoreWindowBounds: () => {},
        ...overrides,
    });
    return svc;
}

export function makePersistenceService(overrides: Partial<PersistenceDeps> = {}): PersistenceService {
    return new PersistenceService({
        syncSessionOrder: () => {},
        normalizeGroupFeatureState: () => {},
        updateStatusBar: () => {},
        syncSessionCommands: () => {},
        clearVersionHistoryEntries: () => false,
        resetSessionsToDefault: () => Promise.resolve(),
        notify: () => {},
        saveSettings: () => Promise.resolve(),
        ...overrides,
    });
}

export function makeFrontmatterController(overrides: Partial<FrontmatterDeps> = {}): FrontmatterController {
    return new FrontmatterController({
        registerEvent: () => {},
        isSwitchingSession: false,
        getStartupSettleRemainingMs: () => 0,
        saveCurrentLayoutAsSessionName: (name) =>
            Promise.resolve({ saved: true, created: true, overwritten: false, sessionId: 'x', name }),
        isGroupFeatureEnabled: () => true,
        setActiveGroup: () => Promise.resolve(true),
        switchSession: () => Promise.resolve(true),
        ...overrides,
    });
}
