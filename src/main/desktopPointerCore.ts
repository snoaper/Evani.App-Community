// The trusted owner supplies native identity/geometry; model arguments never do.
export interface PointerContext {
    token: string;
    windowId: number;
    pid: number;
    created: string;
    x: number;
    y: number;
    width: number;
    height: number;
    image?: {
        data: string;
        mimeType: 'image/png';
    };
}
export interface PointerSnapshot {
    context: PointerContext;
    imageWidth: number;
    imageHeight: number;
    at: number;
}
export interface PointerDrag {
    token: string;
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    durationMs: number;
}
export function pointerContext(raw: unknown): PointerContext | null {
    const c = raw as PointerContext;
    if (!c || typeof c.token !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(c.token) || !/^\d{1,24}$/.test(c.created) || ![c.windowId, c.pid, c.x, c.y, c.width, c.height].every(Number.isSafeInteger) || c.windowId <= 0 || c.pid <= 0 || c.width <= 0 || c.height <= 0 || c.width > 32000 || c.height > 32000)
        return null;
    const image = c.image;
    const size = image && typeof image.data === 'string' ? screenshotDimensions(image.data) : null;
    if (image !== undefined && (image.mimeType !== 'image/png' || typeof image.data !== 'string' || image.data.length > 9000000 || !size || Math.max(size.width, size.height) > 1280))
        return null;
    return { token: c.token, windowId: c.windowId, pid: c.pid, created: c.created, x: c.x, y: c.y, width: c.width, height: c.height, ...(image ? { image } : {}) };
}
export const samePointerWindow = (a: PointerContext, b: PointerContext) => ['windowId', 'pid', 'created', 'x', 'y', 'width', 'height'].every(k => a[k as keyof PointerContext] === b[k as keyof PointerContext]);
export function screenshotDimensions(base64: string): {
    width: number;
    height: number;
} | null {
    if (base64.length > 30000000)
        return null;
    const b = Buffer.from(base64, 'base64');
    let width = 0, height = 0;
    if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && b.toString('ascii', 12, 16) === 'IHDR') {
        width = b.readUInt32BE(16);
        height = b.readUInt32BE(20);
    }
    else if (b[0] === 255 && b[1] === 216) {
        for (let at = 2, count = 0; at + 4 <= b.length && count++ < 256;) {
            if (b[at] !== 255)
                return null;
            const marker = b[at + 1], size = b.readUInt16BE(at + 2);
            if (size < 2 || at + 2 + size > b.length)
                return null;
            if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker) && size >= 7) {
                height = b.readUInt16BE(at + 5);
                width = b.readUInt16BE(at + 7);
                break;
            }
            at += size + 2;
        }
    }
    return width > 0 && height > 0 && width <= 32000 && height <= 32000 ? { width, height } : null;
}
export function pointerDrag(snapshot: PointerSnapshot | undefined, step: Record<string, unknown>, now: number): PointerDrag {
    if (!snapshot || now < snapshot.at || now - snapshot.at > 30000)
        throw Error('Use desktop look with pointer:true for a fresh screenshot of this window before an approved foreground drag.');
    const { context: c, imageWidth: w, imageHeight: h } = snapshot;
    if (Math.abs(w / h - c.width / c.height) > 0.005 * Math.max(1, c.width / c.height))
        throw Error('The screenshot geometry could not be matched to the native window; no pointer input was sent.');
    if (step.element !== undefined || step.button !== undefined && step.button !== 'left' || step.modifiers !== undefined && (!Array.isArray(step.modifiers) || step.modifiers.length > 0) || step.keys !== undefined || step.key !== undefined)
        throw Error('Approved foreground dragging supports one left-button drag using screenshot coordinates only.');
    const points = [step.from_x, step.from_y, step.to_x, step.to_y];
    if (!points.every(v => typeof v === 'number' && Number.isFinite(v)) || points.some((v, i) => (v as number) < 0 || (v as number) >= (i % 2 ? h : w)))
        throw Error('Drag endpoints must be inside the latest window screenshot.');
    const duration = step.duration_ms ?? 500;
    if (typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration < 50 || duration > 1500)
        throw Error('Foreground drag duration must be between 50 and 1500 milliseconds.');
    const [fromX, fromY, toX, toY] = points.map((v, i) => Math.min((i % 2 ? c.height : c.width) - 1, Math.floor((v as number) * (i % 2 ? c.height / h : c.width / w))));
    return { token: c.token, fromX, fromY, toX, toY, durationMs: duration };
}
