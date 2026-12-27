import { mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
const STALE_MS = 90_000;
const BEAT_MS = 20_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function testSlotDir(env = process.env) {
    return join(env.TEAM_QUEUE_DIR?.trim() || "/team-queue", "bc-test-slots");
}
function readConfig(dir) {
    try {
        const c = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
        const max = Math.floor(Number(c.max));
        if (!(max > 0))
            return undefined;
        const wait = Number(c.maxWaitSec);
        return { max, maxWaitSec: Number.isFinite(wait) && wait >= 0 ? Math.min(wait, 600) : 180 };
    }
    catch {
        return undefined;
    }
}
function ownerOf(slot) {
    try {
        return readFileSync(join(slot, "owner"), "utf8");
    }
    catch {
        return undefined;
    }
}
/** Takes a slot folder, or removes a stale one so that the next round can take it. */
function tryTake(slot, token, now) {
    try {
        mkdirSync(slot);
    }
    catch (e) {
        if (e.code !== "EEXIST")
            throw e;
        try {
            const seen = ownerOf(slot);
            if (now - statSync(slot).mtimeMs > STALE_MS) {
                const old = `${slot}.stale-${token}`;
                renameSync(slot, old);
                // Another waiter can replace the stale folder between the check and the rename: one run over the limit, never a lost run.
                if (ownerOf(old) !== seen)
                    console.error(`[MCP] test slot ${slot}: a fresh slot was removed as stale`);
                rmSync(old, { recursive: true, force: true });
            }
        }
        catch {
            /* another run released or removed it */
        }
        return false;
    }
    writeFileSync(join(slot, "owner"), token, "utf8");
    return true;
}
export async function acquireTestSlot(opts = {}) {
    const dir = opts.dir ?? testSlotDir();
    const now = opts.now ?? Date.now;
    const start = now();
    const none = () => ({ waitedMs: now() - start, held: false, release: () => undefined });
    try {
        for (;;) {
            const config = readConfig(dir);
            if (!config)
                return none();
            const token = randomUUID();
            for (let i = 1; i <= config.max; i++) {
                const slot = join(dir, `slot-${i}`);
                if (!tryTake(slot, token, now()))
                    continue;
                const mine = () => ownerOf(slot) === token;
                const beat = setInterval(() => {
                    try {
                        if (mine())
                            utimesSync(slot, new Date(), new Date());
                    }
                    catch {
                        /* the slot is only a limit */
                    }
                }, BEAT_MS);
                beat.unref();
                return {
                    waitedMs: now() - start,
                    held: true,
                    release: () => {
                        clearInterval(beat);
                        try {
                            if (mine())
                                rmSync(slot, { recursive: true, force: true });
                        }
                        catch {
                            /* goes stale by itself */
                        }
                    },
                };
            }
            if (now() - start >= config.maxWaitSec * 1000)
                return none();
            await sleep(opts.pollMs ?? 3000);
        }
    }
    catch {
        return none();
    }
}
//# sourceMappingURL=testSlots.js.map