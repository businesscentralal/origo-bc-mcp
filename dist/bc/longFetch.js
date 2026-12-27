/**
 * Node's built-in fetch drops a request when the answer has not started after 300 seconds. Business Central then
 * cancels the work: installing a large test app was rolled back that way (27.12.2026). Publish, install and other
 * extension calls wait longer.
 */
export const LONG_REQUEST_MS = 20 * 60_000;
const DISPATCHER = Symbol.for("undici.globalDispatcher.1");
const agents = new Map();
/** Fetch options for a slow request. Empty when this Node version does not expose its dispatcher. */
export async function longRequest(ms = LONG_REQUEST_MS) {
    if (!agents.has(ms)) {
        const holder = globalThis;
        if (!holder[DISPATCHER]) {
            // Node creates the dispatcher the first time fetch is used; this request opens no connection.
            await fetch("data:,").catch(() => undefined);
        }
        const current = holder[DISPATCHER];
        if (!current)
            return {};
        try {
            agents.set(ms, new current.constructor({ headersTimeout: ms, bodyTimeout: ms }));
        }
        catch {
            return {};
        }
    }
    return { dispatcher: agents.get(ms) };
}
//# sourceMappingURL=longFetch.js.map