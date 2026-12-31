/**
 * library/abort.js — opt-in cooperative cancellation for long READ-ONLY loops.
 *
 * @why `library/auth.js` attaches `req.signal` (an AbortSignal that fires when the caller —
 *      typically the Router after its forward timeout — closes the connection). Before this
 *      module nothing read it, so a heavy `list()` kept burning CPU / Redis round-trips for a
 *      response nobody would ever receive (e.g. 10 concurrent retries of a slow list).
 *
 * @attention Deliberately OPT-IN, and only for operations that are safe to abandon midway:
 *   - Pass a signal ONLY into pure reads (`entity.list/listAll/multiGet`,
 *     `fulfillment.instance.list`, `storage.asset.list` keyword scan). Abandoning a read
 *     leaves no partial state.
 *   - NEVER wire it into writes or maintenance (`deleteMany`, `compact`,
 *     `migrateFieldIndexes`, `migrateCursorIndex`, `fulfillment.instance.reindex`): a
 *     half-applied write or half-rebuilt index is worse than finishing work whose reply is
 *     lost. Those keep the pre-existing "run to completion" behavior (compact is already
 *     bounded by `timeBudgetMs`).
 *   - It is never inferred from ambient context (walContext): a write handler that happens to
 *     call `list()` between two writes must not be cut in half. The caller decides.
 *   - Only a real `AbortSignal` counts. JSON-RPC params are plain JSON, so a client cannot
 *     forge `{ aborted: true }` into a service that spreads params into `list()`.
 */

// -32007 RETRY_LATER (registered in library/jsonrpc.js CODES): transient — the caller already
// gave up; a retry is the correct reaction. Inline (not a named helper) on purpose.
const ABORTED_CODE = -32007;

function isAbortSignal(signal) {
    return typeof AbortSignal !== 'undefined' && signal instanceof AbortSignal;
}

function isAborted(signal) {
    return isAbortSignal(signal) && signal.aborted === true;
}

/**
 * Throw a JSON-RPC style error if `signal` is a real, already-aborted AbortSignal.
 * No-op for `undefined` / `null` / anything that is not an AbortSignal.
 */
function throwIfAborted(signal) {
    if (isAborted(signal)) {
        throw { code: ABORTED_CODE, message: 'Request aborted: client disconnected', aborted: true };
    }
}

module.exports = { ABORTED_CODE, isAbortSignal, isAborted, throwIfAborted };
