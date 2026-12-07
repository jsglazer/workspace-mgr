// Pure utilities ported from the reference plugin's src/utils.js. No `obsidian`
// import: platform detection uses `navigator` defensively so these run headless.

export function generateId(): string {
    return Date.now().toString(36) + Math.random().toString(36).substring(2, 11);
}

/**
 * True for an id that can safely name a mirror file ({id}.json) and key a plain
 * object. Generated ids are lower-case base 36; hand-made ones get some leeway.
 */
export function isSafeSessionId(id: unknown): boolean {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(id)) return false;
    // "index" is the mirror's own index file.
    return id.toLowerCase() !== 'index' && !Object.prototype.hasOwnProperty.call(Object.prototype, id);
}

/** 53-bit string hash (cyrb53), for spotting changed content. Not cryptographic. */
export function hashString(text: string): number {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export function isMacPlatform(): boolean {
    return (
        typeof navigator !== 'undefined' &&
        typeof navigator.platform === 'string' &&
        navigator.platform.indexOf('Mac') !== -1
    );
}

export interface ModifierEvent {
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
}

export function isModPressed(e: ModifierEvent | null | undefined): boolean {
    if (!e) return false;
    return isMacPlatform() ? !!e.metaKey : !!e.ctrlKey;
}

export function isModShiftPressed(e: ModifierEvent | null | undefined): boolean {
    return isModPressed(e) && !!(e && e.shiftKey);
}
