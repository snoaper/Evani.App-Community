import { askWorkJob, nextRequest, ownerOn, sendWorkJob, workJobStatus } from './processJob';
import { pointerContext, type PointerContext, type PointerDrag } from './desktopPointerCore';
import type { ToolOutcome } from './cuaDriverClientCore';
export async function nativePointerContext(windowId: number, pid: number): Promise<PointerContext | null> {
    if (!ownerOn() || workJobStatus().pointer !== true)
        return null;
    const req = nextRequest(), reply = await askWorkJob(`pointer-context ${req} ${JSON.stringify({ windowId, pid })}`, req, 3000);
    const context = reply?.kind === 'pointer' && reply.info.ok === true ? pointerContext({ ...reply.info.context as object, ...(reply.info.image ? { image: reply.info.image } : {}) }) : null;
    return context?.windowId === windowId && context.pid === pid ? context : null;
}
export async function nativePointerDrag(drag: PointerDrag, signal: AbortSignal): Promise<ToolOutcome> {
    if (signal.aborted || !ownerOn() || workJobStatus().pointer !== true)
        throw Error('Foreground pointer control is stopped or its native guardian is unavailable.');
    const req = nextRequest();
    const cancel = () => { sendWorkJob(`pointer-cancel ${nextRequest()} ${JSON.stringify({ token: drag.token })}`); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        const reply = await askWorkJob(`pointer-drag ${req} ${JSON.stringify(drag)}`, req, 5000);
        if (!reply) {
            cancel();
            throw Error('The native pointer guardian did not confirm release. No gesture will be retried automatically.');
        }
        if (signal.aborted)
            throw Error('Foreground drag was stopped.');
        if (reply.kind !== 'pointer' || reply.info.ok !== true)
            throw Error(reply?.kind === 'pointer' && typeof reply.info.error === 'string' ? reply.info.error.slice(0, 400) : 'The native guardian refused the gesture.');
        return { ok: true, text: 'Approved foreground drag dispatched; inspect the resulting screenshot.', images: [], structured: {} };
    }
    finally {
        signal.removeEventListener('abort', cancel);
    }
}
