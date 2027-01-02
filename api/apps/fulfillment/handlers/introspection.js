/**
 * Service Capability Registry (Introspection)
 *
 * @why Defines the service's surface area. The Router fetches this during
 *      handshake to populate its global routing and capability map.
 * @attention
 *   - `ai: true`     — method may be autonomously invoked by the LLM
 *   - `public: true` — Router bypasses RBAC permission check
 */

// --- RETURN CONTRACT VOCABULARY (returns_schema) ---
//
// `returns_schema` is the typed, machine-checkable return contract (library/contract.js
// dialect — the same flat rule-items as `params`). It is what returns-contract.test.js
// asserts the ACTUAL handler output against, and what the fulfillment profile linter
// resolves a meta_field source.pick path against. Verified against logic/instance.js,
// logic/profile.js (Entity Factory, library/entity.js), library/relay.js and the index.js
// wrappers (2026-06-18).
//
// `required: true` is set ONLY for keys present AND non-null on EVERY non-throwing path —
// checkParams (library/validate.js) treats a null value under a required rule as a
// violation, so nullable keys (prevState/createdBy at create) are typed but NOT required.
//
// ⚠ FIELD SEMANTICS (the traps these schemas document):
//   - lifecycle field is `state` (DRAFT → …), NOT `status`. An instance has NO `status`
//     key at all. A profile (Entity-Factory record) carries `status` (ACTIVE | DELETED) —
//     the record lifecycle — and NO `state`. Picking the wrong one silently mis-branches.
//   - `_tasks` (Router async-dispatch array) is present on transition/cancel/hold/override
//     but ABSENT on resume — and on create/get/update. NON-UNIFORM across siblings; see
//     codeBugsFlagged. It is declared (required) only on the four methods that emit it.
//   - profile.delete (softDelete) returns the full entity record (an `update` with
//     status=DELETED), whereas profile.destroy returns { success: true }. Different shapes.

// Instance record (logic/instance.js create()): the always-present, always-non-null core.
// prevState/createdBy are null at create → typed but not required. pending_callbacks/
// updatedAt are present-but-optional (updatedAt only after update()).
const INSTANCE_BASE = [
    { name: 'id',                type: 'string',  required: true },
    { name: 'sourceId',         type: 'string',  required: true },
    { name: 'profileId',        type: 'string',  required: true },
    { name: 'state',            type: 'string',  required: true },   // BUSINESS lifecycle (no `status` key)
    { name: 'stateChangedAt',   type: 'number',  required: true },
    { name: 'createdAt',        type: 'number',  required: true },
    { name: 'meta',             type: 'object',  required: true },
    { name: 'history',          type: 'array',   required: true },
    { name: 'prevState',        type: 'string' },                   // null at create; set after a transition
    { name: 'createdBy',        type: 'string' },                   // req.user || null
    { name: 'pending_callbacks',       type: 'array' },            // [] at create; populated by instance.token.issue
    { name: 'pending_delayed_actions', type: 'array' },            // populated when transition actions declare delayMs / notBefore > 0
    { name: 'lastDelayedAction',       type: 'object' },           // { transitionId, firedAt } stamped when flush dispatches a delayed action
    { name: 'firedOnce',               type: 'object' },           // engine-managed v1.8 once-action lock map { [onceKey]: { transitionId, at, event } }
    { name: 'activeKey',               type: 'object' },           // engine-managed v1.8 frozen activeKey { rawKey, indexKey }
    { name: 'lane',                    type: 'object' },           // engine-managed v1.8 lane state { namespace, scope, status, grantedAt?, queuedAt?, position? }
    { name: 'pending_lane_actions',    type: 'array' },            // engine-managed v1.8 actions parked while lane status is QUEUED
    { name: 'assist',                  type: 'object' },           // engine-managed v1.8 assist triage counters { autoResumes, byRule, lastDecision? }
    { name: 'barrierCheckins',         type: 'array' },            // engine-managed v1.8 in-process barrier_checkin audit/error trail
    { name: 'suspension',              type: 'object' },           // populated while suspended in ASSIST_REQUIRED; null/absent otherwise
    { name: 'deduplicated',     type: 'boolean' },                  // true when create({ idempotent: true }) replays existing instance
    { name: 'updatedAt',        type: 'number' },                   // only stamped by instance.update()
    { name: 'updatedBy',        type: 'string' },                   // req.user || null; only stamped by instance.update()
];
// transition/cancel/hold/override return advance() = { ...instance, _tasks } — _tasks is
// always at least [] on these four paths (NOT on resume).
const INSTANCE_WITH_TASKS = [
    ...INSTANCE_BASE,
    { name: '_tasks', type: 'array', required: true },
    { name: '_peerDispatch', type: 'array' }, // present when transition executes peer_rpc_with_callback actions
    { name: '_lane', type: 'object' },        // present when target state participates in profile.concurrency.lane ({ status, position })
];

// Profile = Entity-Factory record (library/entity.js). create/get/update/restore/delete all
// resolve to a stored record: id + status always present; the rest stamped by create.
const PROFILE_RETURN = [
    { name: 'id',           type: 'string', required: true },
    { name: 'status',       type: 'string', required: true },   // ENTITY lifecycle: ACTIVE | DELETED (no `state` key)
    { name: 'name',         type: 'string' },
    { name: 'idPrefix',     type: 'string' },                   // optional business instance ID prefix (e.g. 'FL-INV')
    { name: 'transitions',  type: 'array'  },                   // optional create param
    { name: 'stateTtls',    type: 'object' },                   // optional per-state timeout map { STATE: { ttlMs, event, reason? } }
    { name: 'stateGuards',  type: 'object' },                   // optional v1.8 executable state guards { STATE: { terminal?, nonRepeatable? } }
    { name: 'concurrency',  type: 'object' },                   // optional v1.8 activeKey + cross-profile shared resource lane
    { name: 'assistPolicy',    type: 'object' },                   // optional v1.8 deterministic suspension triage & bounded auto-resume
    { name: 'indexMetaFields', type: 'array'  },                   // optional declarative scalar meta keys indexed for O(log N + limit) list queries (excluded from execDigest)
    { name: 'state_meta',      type: 'object' },                   // optional UI-only presentation metadata (label/group/terminal; excluded from execDigest)
    { name: 'createdAt',    type: 'number' },
    { name: 'updatedAt',    type: 'number' },
];
const LIST_RETURN = [
    { name: 'items', type: 'array',  required: true },
    { name: 'total', type: 'number', required: true },
];

const methods = [
    // --- Instance Methods ---
    {
        name: 'fulfillment.instance.create',
        params: [
            { name: 'sourceId',   type: 'string',  required: true,  maxLength: 64, pattern: 'id', description: 'Source order ID' },
            { name: 'profileId',  type: 'string',  required: true,  maxLength: 64, pattern: 'id', description: 'Fulfillment profile to apply' },
            { name: 'idPrefix',   type: 'string',  required: false, maxLength: 16, description: 'Optional business ID prefix (e.g. "INV" or "FL-INV" -> FL-INV-YYYYMMDD-NNNN); overrides profile.idPrefix and FULFILLMENT_ID_PREFIX' },
            { name: 'meta',       type: 'object',  required: false, description: 'Initial metadata' },
            { name: 'idempotent', type: 'boolean', required: false, description: 'When true, deduplicates by (profileId, sourceId) within caller $owner scope and returns the existing instance with deduplicated:true' }
        ],
        description: 'Create a new fulfillment instance for an order (set idempotent:true to deduplicate by (profileId, sourceId))',
        returns: ['id', 'sourceId', 'profileId', 'state', 'createdAt'],
        returns_schema: INSTANCE_BASE,   // fresh DRAFT instance (or deduplicated replay); no _tasks
        ai: true
    },
    {
        name: 'fulfillment.instance.get',
        params: [
            { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id', description: 'Instance ID' }
        ],
        description: 'Get fulfillment instance details and state history',
        returns: ['id', 'sourceId', 'profileId', 'state', 'meta', 'history'],
        returns_schema: INSTANCE_BASE,   // stored instance; no _tasks
        ai: true,
        public: false   // narrowed: business-instance reads require a session
    },
    {
        name: 'fulfillment.instance.list',
        params: [
            { name: 'state',              type: 'string',  required: false, maxLength: 64, description: 'Filter by state' },
            { name: 'sourceId',           type: 'string',  required: false, maxLength: 64, pattern: 'id', description: 'Filter by source order ID (exact match) — useful for status lookups or client-side probes when not passing idempotent:true to instance.create' },
            { name: 'profileId',          type: 'string',  required: false, maxLength: 64, pattern: 'id', description: 'Filter by fulfillment profile ID' },
            { name: 'stateChangedBefore', type: 'number',  required: false, description: 'Filter instances whose stateChangedAt <= this epoch ms timestamp (for external sentinel stale/timeout sweeps)' },
            { name: 'activeOnly',         type: 'boolean', required: false, description: 'When true, returns only non-terminal instances using the ACTIVE ZSET fast path' },
            { name: 'metaFilter',         type: 'object',  required: false, description: 'Scalar equality filter on meta keys declared in profile.indexMetaFields (requires profileId; uses ZSET secondary index)' },
            { name: 'includeHistory',     type: 'boolean', required: false, description: 'When false, omits full history array from each item and attaches historyCount + lastTransitionId (default true)' },
            { name: 'metaFields',         type: 'array',   required: false, description: 'Optional projection whitelist of meta keys to return in each item (reduces payload size for list views)' },
            { name: 'limit',              type: 'number',  required: false, description: 'Page size (default 50, max 1000)' },
            { name: 'offset',             type: 'number',  required: false, description: 'Page offset' }
        ],
        description: 'List fulfillment instances (supports secondary index filters, activeOnly, and lightweight projection)',
        returns: ['items', 'total'],
        returns_schema: LIST_RETURN,     // { items: instance[], total } — items always [] on empty
        ai: true,
        public: false   // narrowed: business-instance reads require a session
    },
    {
        name: 'fulfillment.instance.reindex',
        params: [
            { name: 'profileId', type: 'string', required: false, maxLength: 64, pattern: 'id', description: 'Optional profile ID to reindex (omit to rebuild all profiles)' },
            { name: 'chunkSize', type: 'number', required: false, description: 'Batch chunk size (default 500, max 2000)' }
        ],
        description: 'Admin/system maintenance: idempotently rebuild secondary ZSET indexes (ALL/ACTIVE/PROFILE/STATE/META) for existing fulfillment instances',
        returns_schema: [
            { name: 'scanned',     type: 'number', required: true },
            { name: 'indexed',     type: 'number', required: true },
            { name: 'skipped',     type: 'number', required: true },
            { name: 'activeCount', type: 'number', required: true },
            { name: 'profiles',    type: 'array',  required: true },
            { name: 'durationMs',  type: 'number', required: true },
        ],
        ai: false
    },
    {
        name: 'fulfillment.instance.transition',
        params: [
            { name: 'id',                   type: 'string', required: true,  maxLength: 64, pattern: 'id', description: 'Instance ID' },
            { name: 'event',                type: 'string', required: true,  maxLength: 64, description: 'Transition event/trigger name, defined in the applied profile transitions[].event. The engine matches (event, from=current state) and derives the target state from the matched rule\'s `to` field — the caller does NOT pass the target state.' },
            { name: 'metaUpdate',           type: 'object', required: false, description: 'Metadata merged into instance.meta BEFORE the JsonLogic condition is evaluated' },
            { name: 'meta',                 type: 'object', required: false, description: 'Alias for metaUpdate (create/update call this field `meta`; both merge identically). Prefer metaUpdate — it names the merge semantics.' },
            { name: 'expectedTransitionId', type: 'string', required: false, maxLength: 80, description: 'Optimistic concurrency guard: if supplied, must match the latest history[].transition_id (e.g. FL-20261019-1234-T2) or the transition is rejected (prevents ABA stale callbacks in self-healing loops)' }
        ],
        description: 'Trigger a state transition on a fulfillment instance. Transitions must be defined in the applied profile; the engine evaluates JsonLogic conditions before applying. Metadata goes in `metaUpdate` (`meta` accepted as an alias).',
        returns_schema: INSTANCE_WITH_TASKS,   // { ...instance, _tasks } — _tasks for Router async dispatch
        ai: false
    },
    {
        name: 'fulfillment.instance.cancel',
        params: [
            { name: 'id',                   type: 'string',  required: true,  maxLength: 64,  pattern: 'id', description: 'Instance ID' },
            { name: 'reason',               type: 'string',  required: true,  maxLength: 512, description: 'Cancellation reason (written to meta.cancel_reason)' },
            { name: 'notifyCustomer',       type: 'boolean', required: false, description: 'Whether to notify the customer' },
            { name: 'metaUpdate',           type: 'object',  required: false, description: 'Additional metadata merged into instance.meta upon cancellation' },
            { name: 'meta',                 type: 'object',  required: false, description: 'Alias for metaUpdate' },
            { name: 'expectedTransitionId', type: 'string',  required: false, maxLength: 80,  description: 'Optimistic concurrency guard against stale cancel calls' }
        ],
        description: 'Business-semantic cancel: writes the reason to meta and fires the profile cancel_requested transition (or terminates a suspended instance into CANCELLED).',
        returns_schema: INSTANCE_WITH_TASKS,   // advance() → { ...instance, _tasks }
        ai: false
    },
    {
        name: 'fulfillment.instance.hold',
        params: [
            { name: 'id',             type: 'string', required: true,  maxLength: 64,  pattern: 'id', description: 'Instance ID' },
            { name: 'reason',         type: 'string', required: true,  maxLength: 512, description: 'Hold reason (written to meta.hold_reason)' },
            { name: 'expectedResume', type: 'string', required: false, maxLength: 64,  description: 'Expected resume time (ISO 8601)' }
        ],
        description: 'Pause an instance: fires the profile hold_requested transition. prevState is recorded so resume restores it.',
        returns_schema: INSTANCE_WITH_TASKS,   // advance() → { ...instance, _tasks }
        ai: false
    },
    {
        name: 'fulfillment.instance.suspend',
        params: [
            { name: 'id',                   type: 'string', required: true,  maxLength: 64,   pattern: 'id', description: 'Instance ID' },
            { name: 'reason',               type: 'string', required: true,  maxLength: 512,  description: 'Human-readable suspension reason (e.g. CAPTCHA or QR login required)' },
            { name: 'reasonCode',           type: 'string', required: false, maxLength: 64,   description: 'Structured reason code (e.g. CAPTCHA, OTP_REQUIRED, SESSION_EXPIRED, DOM_DRIFT, MANUAL_INTERVENTION)' },
            { name: 'suspendState',         type: 'string', required: false, maxLength: 64,   description: 'Target parked state (UPPER_SNAKE_CASE; default ASSIST_REQUIRED)' },
            { name: 'checkpoint',           type: 'object', required: false, description: 'Structured RPA breakpoint context (step, cursor, pageUrl) restored on resume' },
            { name: 'aiSuggestion',         type: 'string', required: false, maxLength: 1000, description: 'Optional operator guidance / remediation hint' },
            { name: 'metaUpdate',           type: 'object', required: false, description: 'Metadata merged into instance.meta upon suspension' },
            { name: 'meta',                 type: 'object', required: false, description: 'Alias for metaUpdate' },
            { name: 'expectedTransitionId', type: 'string', required: false, maxLength: 80,   description: 'Optimistic concurrency guard against stale suspend calls' }
        ],
        description: 'Suspend an instance from ANY active state into ASSIST_REQUIRED with a structured breakpoint stack (blockedState + checkpoint), orthogonal to profile.transitions.',
        returns_schema: INSTANCE_BASE,
        ai: false
    },
    {
        name: 'fulfillment.instance.resume',
        params: [
            { name: 'id',                   type: 'string', required: true,  maxLength: 64,  pattern: 'id', description: 'Instance ID' },
            { name: 'resolution',           type: 'string', required: false, maxLength: 512, description: 'Human assist resolution note (recorded in history and meta.last_assist_resolution)' },
            { name: 'metaUpdate',           type: 'object', required: false, description: 'Metadata merged into instance.meta on resume' },
            { name: 'meta',                 type: 'object', required: false, description: 'Alias for metaUpdate' },
            { name: 'expectedTransitionId', type: 'string', required: false, maxLength: 80,  description: 'Optimistic concurrency guard: if supplied, must match the latest history[].transition_id or the resume is rejected' }
        ],
        description: 'Resume a suspended (ASSIST_REQUIRED) or held instance back to its blockedState / prevState.',
        // ⚠ NON-UNIFORM: resume returns the bare instance — NO _tasks (unlike transition/cancel/
        //   hold/override, its advance() siblings). prevState is non-null here (resume requires it).
        returns_schema: INSTANCE_BASE,
        ai: false
    },
    {
        name: 'fulfillment.instance.reap',
        params: [
            { name: 'profileId', type: 'string',  required: false, maxLength: 64, pattern: 'id', description: 'Optional profile filter' },
            { name: 'dryRun',    type: 'boolean', required: false, description: 'When true, reports expired instances without mutating state' },
            { name: 'limit',     type: 'number',  required: false, description: 'Max expired instances to reap in one sweep (default 100, max 1000)' }
        ],
        description: 'Admin/scheduled reaper: sweep instances whose current state exceeded profile.stateTtls[state].ttlMs and fire the configured timeout transition.',
        returns_schema: [
            { name: 'scanned', type: 'number',  required: true },
            { name: 'expired', type: 'number',  required: true },
            { name: 'reaped',  type: 'array',   required: true },
            { name: 'skipped', type: 'array',   required: true },
            { name: 'dryRun',  type: 'boolean', required: true },
            { name: '_tasks',  type: 'array',   required: true },
        ],
        ai: false
    },
    {
        name: 'fulfillment.instance.flush',
        params: [
            { name: 'limit',  type: 'number',  required: false, description: 'Max due delayed actions to dispatch in one sweep (default 50, max 500)' },
            { name: 'dryRun', type: 'boolean', required: false, description: 'When true, reports due delayed actions without mutating state or dispatching' }
        ],
        description: 'Admin/background worker: dispatch due declarative delayed transition actions (delayMs / notBefore) bound to their expectedTransitionId.',
        returns_schema: [
            { name: 'due',      type: 'number',  required: true },
            { name: 'executed', type: 'number',  required: true },
            { name: 'dropped',  type: 'number',  required: true },
            { name: 'dryRun',   type: 'boolean', required: true },
            { name: '_tasks',   type: 'array',   required: true },
        ],
        ai: false
    },
    {
        name: 'fulfillment.instance.token.issue',
        params: [
            { name: 'id',                    type: 'string',  required: true,  maxLength: 64, pattern: 'id', description: 'Instance ID to scope the callback token to' },
            { name: 'allowedEvents',         type: 'array',   required: true,  description: 'Non-empty whitelist of transition event names this token is allowed to trigger' },
            { name: 'ttlMs',                 type: 'number',  required: false, description: 'Token lifetime in ms (default 3600000 = 1h, max 7d)' },
            { name: 'bindCurrentTransition', type: 'boolean', required: false, description: 'When true (default), binds expectedTransitionId to current history tail to prevent ABA stale callbacks' }
        ],
        description: 'Issue a single-use capability callback token scoped to one instance + allowedEvents (returned once; SHA-256 stored).',
        returns_schema: [
            { name: 'callbackToken',        type: 'string', required: true },
            { name: 'tokenId',              type: 'string', required: true },
            { name: 'instanceId',           type: 'string', required: true },
            { name: 'allowedEvents',        type: 'array',  required: true },
            { name: 'expiresAt',            type: 'number', required: true },
            { name: 'expectedTransitionId', type: 'string' },
        ],
        ai: false
    },
    {
        name: 'fulfillment.instance.callback',
        params: [
            { name: 'event',         type: 'string', required: true,  maxLength: 64,  description: 'Transition event name (must be in the token allowedEvents)' },
            { name: 'metaUpdate',    type: 'object', required: false, description: 'Evidence/metadata merged into instance.meta before condition & evidence gates' },
            { name: 'meta',          type: 'object', required: false, description: 'Alias for metaUpdate' },
            { name: 'callbackToken', type: 'string', required: false, maxLength: 128, description: 'Fallback when Authorization: Bearer <flcb_...> or X-Callback-Token header cannot be set (redacted in logs)' }
        ],
        description: 'PUBLIC single-use capability callback endpoint: atomically consumes flcb_... token (prefer Authorization: Bearer header) and advances the bound instance.',
        returns_schema: INSTANCE_WITH_TASKS,
        ai: false,
        public: true
    },
    {
        name: 'fulfillment.instance.override',
        params: [
            { name: 'id',         type: 'string',  required: true,  maxLength: 64,  pattern: 'id', description: 'Instance ID' },
            { name: 'event',      type: 'string',  required: true,  maxLength: 64,  description: 'Event to force; target state comes from the matched rule, condition is skipped' },
            { name: 'reason',     type: 'string',  required: true,  maxLength: 512, description: 'Override justification (audited; history entry marked forced:true)' },
            { name: 'replayOnce', type: 'boolean', required: false, description: 'When true, permits re-firing actions locked with once:true (recorded in history[].replayOnce; default false)' }
        ],
        description: 'Admin force-advance, skipping the JsonLogic condition. Requires admin permit.',
        returns_schema: INSTANCE_WITH_TASKS,   // advance() → { ...instance, _tasks } (history entry forced:true)
        ai: false
    },
    {
        name: 'fulfillment.instance.update',
        params: [
            { name: 'id',                   type: 'string', required: true,  maxLength: 64, pattern: 'id', description: 'Instance ID' },
            { name: 'meta',                 type: 'object', required: false, description: 'Metadata to MERGE into instance.meta (e.g. cached meta_fields.source values pulled by the frontend)' },
            { name: 'expectedTransitionId', type: 'string', required: false, maxLength: 80, description: 'Optimistic concurrency guard: if supplied, must match the latest history[].transition_id or the update is rejected' }
        ],
        description: 'Update instance metadata (merges meta). Used to cache meta_fields.source values before a transition evaluates its condition.',
        // update() always stamps updatedAt and returns the bare instance — no _tasks.
        returns_schema: [
            ...INSTANCE_BASE.filter((r) => r.name !== 'updatedAt'),
            { name: 'updatedAt', type: 'number', required: true },
            // updatedBy is stamped on every update() but is null for un-authenticated
            // callers (req.user || null) → typed, not required.
        ],
        ai: false
    },

    // --- Profile Methods ---
    {
        name: 'fulfillment.profile.create',
        params: [
            { name: 'id',           type: 'string', required: true,  maxLength: 64, pattern: 'id', description: 'Profile unique key (e.g. standard_trade)' },
            { name: 'name',         type: 'string', required: true,  maxLength: 128, description: 'Human-readable profile name' },
            { name: 'idPrefix',     type: 'string', required: false, maxLength: 16,  description: 'Optional business ID prefix for instances created under this profile (e.g. "INV" or "FL-INV")' },
            { name: 'transitions',  type: 'array',  required: false, description: 'Transition rules array (optional evidence gate and prepare per rule)' },
            { name: 'meta_fields',  type: 'array',  required: false, description: 'Sourced/metaUpdate fields' },
            { name: 'stateTtls',    type: 'object', required: false, description: 'Optional per-state TTL map { STATE: { ttlMs, event, reason? } } swept by instance.reap' },
            { name: 'stateGuards',  type: 'object', required: false, description: 'Optional v1.8 executable state guards { STATE: { terminal?, nonRepeatable? } }' },
            { name: 'concurrency',  type: 'object', required: false, description: 'Optional v1.8 activeKey + cross-profile shared resource lane configuration' },
            { name: 'assistPolicy',    type: 'object', required: false, description: 'Optional v1.8 deterministic suspension triage & bounded auto-resume rules' },
            { name: 'indexMetaFields', type: 'array',  required: false, description: 'Optional list (max 8) of scalar meta keys to maintain ZSET secondary indexes for fast metaFilter queries (excluded from execDigest)' },
            { name: 'state_meta',      type: 'object', required: false, description: 'Optional UI-only presentation metadata (label/group/terminal; excluded from execDigest)' }
        ],
        description: 'Create a fulfillment profile (state machine configuration)',
        returns_schema: PROFILE_RETURN,   // entity.create() → { status, ...params, id, createdAt, updatedAt }
        ai: false
    },
    {
        name: 'fulfillment.profile.get',
        params: [
            { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id', description: 'Profile ID' }
        ],
        description: 'Get a fulfillment profile',
        returns: ['id', 'name', 'status', 'transitions'],
        returns_schema: PROFILE_RETURN,   // stored entity record (NOT_FOUND throws, never returns null)
        ai: true
    },
    {
        name: 'fulfillment.profile.list',
        params: [
            { name: 'limit',  type: 'number', required: false, description: 'Page size (default 50)' },
            { name: 'offset', type: 'number', required: false, description: 'Page offset' }
        ],
        description: 'List fulfillment profiles (bounded set in typical deployments; paginated via limit/offset)',
        returns: ['items', 'total'],
        returns_schema: LIST_RETURN,      // entity.list() → { items, total }
        ai: true
    },
    {
        name: 'fulfillment.profile.update',
        params: [
            { name: 'id',           type: 'string', required: true,  maxLength: 64, pattern: 'id', description: 'Profile ID' },
            { name: 'name',         type: 'string', required: false, maxLength: 128, description: 'Human-readable profile name' },
            { name: 'idPrefix',     type: 'string', required: false, maxLength: 16,  description: 'Optional business ID prefix for instances created under this profile (e.g. "INV" or "FL-INV"; pass null to clear)' },
            { name: 'transitions',  type: 'array',  required: false, description: 'Transition rules array' },
            { name: 'meta_fields',  type: 'array',  required: false, description: 'Sourced/metaUpdate fields' },
            { name: 'stateTtls',    type: 'object', required: false, description: 'Optional per-state TTL map { STATE: { ttlMs, event, reason? } }' },
            { name: 'stateGuards',  type: 'object', required: false, description: 'Optional v1.8 executable state guards { STATE: { terminal?, nonRepeatable? } }' },
            { name: 'concurrency',  type: 'object', required: false, description: 'Optional v1.8 activeKey + cross-profile shared resource lane configuration' },
            { name: 'assistPolicy',    type: 'object', required: false, description: 'Optional v1.8 deterministic suspension triage & bounded auto-resume rules' },
            { name: 'indexMetaFields', type: 'array',  required: false, description: 'Optional list (max 8) of scalar meta keys to maintain ZSET secondary indexes for fast metaFilter queries (excluded from execDigest)' },
            { name: 'state_meta',      type: 'object', required: false, description: 'Optional UI-only presentation metadata (label/group/terminal; excluded from execDigest)' }
        ],
        description: 'Update a fulfillment profile',
        returns_schema: PROFILE_RETURN,   // entity.update() → merged record + updatedAt
        ai: false
    },
    {
        name: 'fulfillment.profile.delete',
        params: [
            { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id', description: 'Profile ID' }
        ],
        description: 'Soft delete a fulfillment profile',
        // ⚠ softDelete=true → delete() is an update(status=DELETED) and returns the FULL entity
        //   record (status: 'DELETED'), NOT { success: true }. Differs from destroy. See codeBugsFlagged.
        returns_schema: PROFILE_RETURN,
        ai: false
    },
    {
        name: 'fulfillment.profile.restore',
        params: [
            { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id', description: 'Profile ID' }
        ],
        description: 'Restore a soft-deleted fulfillment profile',
        // returns the entity record: update(status=ACTIVE), or the existing record verbatim if
        // it was not DELETED — both are PROFILE_RETURN-shaped.
        returns_schema: PROFILE_RETURN,
        ai: false
    },
    {
        name: 'fulfillment.profile.destroy',
        params: [
            { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id', description: 'Profile ID' }
        ],
        description: 'Permanently delete a fulfillment profile',
        returns_schema: [{ name: 'success', type: 'boolean', required: true }],   // entity.destroy() → { success: true }
        ai: false
    },
    {
        name: 'fulfillment.profile.generate',
        params: [
            { name: 'requirement', type: 'string', required: true, maxLength: 4000, description: 'Natural-language description of the desired fulfillment flow' },
            { name: 'profileId',   type: 'string', required: false, maxLength: 64, description: 'Optional id to stamp onto the candidate' },
            { name: 'maxRepairs',  type: 'number', required: false, description: 'Repair round-trips after the first attempt (default 2, max 5)' }
        ],
        // Returns a CANDIDATE (not created): { profile, lintReport:{errors,warnings}, attempts, ok }.
        // ok=true ⇒ lint found 0 errors (activatable); a human reviews then calls profile.create.
        returns: ['ok'],
        returns_schema: [
            { name: 'ok',         type: 'boolean', required: true },
            { name: 'attempts',   type: 'number',  required: true },
            { name: 'profile',    type: 'object' },                  // null if no valid JSON was produced
            { name: 'lintReport', type: 'object',  required: true }, // { errors:[], warnings:[] }
        ],
        description: 'Generate a fulfillment profile CANDIDATE from a natural-language requirement (LLM → lint → bounded repair). Returns a validated candidate for human review; does NOT create it.',
        ai: false
    },
    {
        name: 'fulfillment.profile.submit',
        params: [
            { name: 'name',           type: 'string', required: false, maxLength: 128, description: 'Profile name (id derived from it if id absent)' },
            { name: 'id',             type: 'string', required: false, maxLength: 64,  description: 'Optional explicit profile id' },
            { name: 'idPrefix',       type: 'string', required: false, maxLength: 16,  description: 'Optional business ID prefix for instances created under this profile (e.g. "INV" or "FL-INV")' },
            { name: 'transitions',    type: 'array',   required: false, description: 'Transition rules' },
            { name: 'meta_fields',    type: 'array',   required: false, description: 'Sourced/metaUpdate fields' },
            { name: 'stateTtls',      type: 'object',  required: false, description: 'Optional per-state TTL map { STATE: { ttlMs, event, reason? } }' },
            { name: 'stateGuards',    type: 'object',  required: false, description: 'Optional v1.8 executable state guards { STATE: { terminal?, nonRepeatable? } }' },
            { name: 'concurrency',    type: 'object',  required: false, description: 'Optional v1.8 activeKey + cross-profile shared resource lane configuration' },
            { name: 'assistPolicy',    type: 'object',  required: false, description: 'Optional v1.8 deterministic suspension triage & bounded auto-resume rules' },
            { name: 'indexMetaFields', type: 'array',   required: false, description: 'Optional list (max 8) of scalar meta keys to maintain ZSET secondary indexes for fast metaFilter queries (excluded from execDigest)' },
            { name: 'state_meta',      type: 'object',  required: false, description: 'Optional UI-only presentation metadata (label/group/terminal; excluded from execDigest)' },
            { name: 'allowedActions', type: 'array',   required: false, description: 'Optional action allow-list (policy/footprint pre-check)' },
            { name: 'enroll',         type: 'boolean', required: false, description: 'Admin only: move the EXISTING trusted profile {id} into the review lane (re-lints it; its instances freeze until approved) instead of creating a new one' }
        ],
        // Submit CREATES a new profile in the review lane: lint-gated → PENDING_REVIEW (NOT
        // usable until approved). With enroll:true it instead flips an existing trusted
        // direct-create profile into PENDING_REVIEW (retroactive governance).
        // ok=false ⇒ rejected at the lint gate (nothing stored/changed); ok=true ⇒ queued for approval.
        returns: ['ok'],
        returns_schema: [
            { name: 'ok',          type: 'boolean', required: true },
            { name: 'id',          type: 'string',  required: true },
            { name: 'reviewState', type: 'string' },                  // PENDING_REVIEW when ok, null when rejected
            { name: 'lintReport',  type: 'object',  required: true },
        ],
        description: 'Submit a fulfillment profile for review (lint-gated → PENDING_REVIEW). Not usable until approved; an external submitter can propose but never self-activate.',
        ai: false
    },
    {
        name: 'fulfillment.profile.approve',
        params: [{ name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id', description: 'Profile ID' }],
        // PENDING_REVIEW → APPROVED (approver must differ from submitter). Now usable.
        returns_schema: [
            { name: 'id',          type: 'string', required: true },
            { name: 'reviewState', type: 'string', required: true },  // APPROVED
        ],
        description: 'Approve a PENDING_REVIEW profile → APPROVED (admin; approver ≠ submitter). The profile becomes usable for instances.',
        ai: false
    },
    {
        name: 'fulfillment.profile.reject',
        params: [
            { name: 'id',     type: 'string', required: true, maxLength: 64, pattern: 'id', description: 'Profile ID' },
            { name: 'reason', type: 'string', required: false, maxLength: 512, description: 'Rejection reason' }
        ],
        returns_schema: [
            { name: 'id',          type: 'string', required: true },
            { name: 'reviewState', type: 'string', required: true },  // REJECTED
        ],
        description: 'Reject a PENDING_REVIEW profile → REJECTED (admin). Stays unusable.',
        ai: false
    },

    // --- Batch Fan-in Barrier Methods ---
    {
        name: 'fulfillment.barrier.create',
        params: [
            { name: 'barrierKey',    type: 'string', required: true,  maxLength: 128, description: 'Unique batch barrier identifier (e.g. erp-daily:2026-11-12)' },
            { name: 'expectedCount', type: 'number', required: true,  description: 'Number of child tasks expected to check in before the barrier settles' },
            { name: 'ttlMs',         type: 'number', required: false, description: 'Deadline in ms before barrier.reap settles the barrier as EXPIRED (default 2h)' },
            { name: 'onSettled',     type: 'object', required: false, description: 'Declarative target fired once when all items check in or TTL expires ({ target: "fulfillment"|"peer"|"local", instanceId?, event?, failedEvent?, timeoutEvent?, endpoint?, method?, callbackToken? })' },
            { name: 'meta',          type: 'object', required: false, description: 'Optional metadata carried into the settled callback' }
        ],
        description: 'Register (or idempotently fetch) a fan-in batch barrier that settles once N child tasks reach terminal state',
        returns_schema: [
            { name: 'barrierKey',     type: 'string',  required: true },
            { name: 'status',         type: 'string',  required: true },
            { name: 'expectedCount',  type: 'number',  required: true },
            { name: 'completedCount', type: 'number',  required: true },
            { name: 'succeeded',      type: 'number',  required: true },
            { name: 'failed',         type: 'number',  required: true },
            { name: 'skipped',        type: 'number',  required: true },
            { name: 'timedOut',       type: 'boolean', required: true },
            { name: 'items',          type: 'object',  required: true },
            { name: 'meta',           type: 'object',  required: true },
            { name: 'createdAt',      type: 'number',  required: true },
            { name: 'expiresAt',      type: 'number',  required: true },
            { name: 'settledAt',      type: 'number' },
            { name: 'deduplicated',   type: 'boolean' },
        ],
        ai: false
    },
    {
        name: 'fulfillment.barrier.checkin',
        params: [
            { name: 'barrierKey', type: 'string', required: true,  maxLength: 128, description: 'Batch barrier key' },
            { name: 'itemId',     type: 'string', required: true,  maxLength: 128, description: 'Unique child task/job ID within the barrier round' },
            { name: 'outcome',    type: 'string', required: false, maxLength: 32,  description: 'Terminal outcome: DONE (default) | FAILED | SKIPPED' },
            { name: 'result',     type: 'object', required: false, description: 'Optional structured output from the child task' }
        ],
        description: 'Atomically check in a child task outcome to a batch barrier; fires onSettled exactly once when completedCount reaches expectedCount',
        returns_schema: [
            { name: 'barrierKey',     type: 'string',  required: true },
            { name: 'status',         type: 'string',  required: true },
            { name: 'expectedCount',  type: 'number',  required: true },
            { name: 'completedCount', type: 'number',  required: true },
            { name: 'succeeded',      type: 'number',  required: true },
            { name: 'failed',         type: 'number',  required: true },
            { name: 'skipped',        type: 'number',  required: true },
            { name: 'timedOut',       type: 'boolean', required: true },
            { name: 'items',          type: 'object',  required: true },
            { name: 'meta',           type: 'object',  required: true },
            { name: 'createdAt',      type: 'number',  required: true },
            { name: 'expiresAt',      type: 'number',  required: true },
            { name: 'settledAt',      type: 'number' },
            { name: 'justSettled',    type: 'boolean', required: true },
            { name: '_tasks',         type: 'array',   required: true },
        ],
        ai: false
    },
    {
        name: 'fulfillment.barrier.get',
        params: [
            { name: 'barrierKey', type: 'string', required: true, maxLength: 128, description: 'Batch barrier key' }
        ],
        description: 'Inspect current progress and child outcomes of a batch barrier',
        returns: ['barrierKey', 'status', 'expectedCount', 'completedCount', 'items'],
        returns_schema: [
            { name: 'barrierKey',     type: 'string',  required: true },
            { name: 'status',         type: 'string',  required: true },
            { name: 'expectedCount',  type: 'number',  required: true },
            { name: 'completedCount', type: 'number',  required: true },
            { name: 'succeeded',      type: 'number',  required: true },
            { name: 'failed',         type: 'number',  required: true },
            { name: 'skipped',        type: 'number',  required: true },
            { name: 'timedOut',       type: 'boolean', required: true },
            { name: 'items',          type: 'object',  required: true },
            { name: 'meta',           type: 'object',  required: true },
            { name: 'createdAt',      type: 'number',  required: true },
            { name: 'expiresAt',      type: 'number',  required: true },
            { name: 'settledAt',      type: 'number' },
        ],
        ai: true
    },
    {
        name: 'fulfillment.barrier.reap',
        params: [
            { name: 'dryRun', type: 'boolean', required: false, description: 'When true, reports expired barriers without mutating state' },
            { name: 'limit',  type: 'number',  required: false, description: 'Max expired barriers to settle in one sweep (default 100)' }
        ],
        description: 'Admin/scheduled reaper: sweep expired PENDING batch barriers into EXPIRED and trigger their onSettled callback once',
        returns_schema: [
            { name: 'scanned', type: 'number',  required: true },
            { name: 'expired', type: 'number',  required: true },
            { name: 'reaped',  type: 'array',   required: true },
            { name: 'dryRun',  type: 'boolean', required: true },
            { name: '_tasks',  type: 'array',   required: true },
        ],
        ai: false
    },

    // --- System Methods ---
    { name: 'ping',     params: [], returns: ['status', 'service', 'version', 'uptime'], description: 'Health check', ai: true, public: true },
    { name: 'methods',  params: [], description: 'Get service surface area',    ai: false, public: true },
    { name: 'entities', params: [], description: 'Get entity schema definitions', ai: false, public: true },

    // Relay bot token lifecycle — admin only
    // set/clear are wrapped in index.js to return a fixed { ok: true }. status proxies
    // relay.status(): hasToken is the only key on BOTH branches ({ hasToken: false } vs the
    // full descriptor); the rest exist only when hasToken === true → typed but not required.
    { name: 'fulfillment.token.set',    params: [{ name: 'token', type: 'string', required: true, maxLength: 512 }, { name: 'expiresAt', type: 'number', required: true }, { name: 'sub', type: 'string', required: false, maxLength: 64 }], returns_schema: [{ name: 'ok', type: 'boolean', required: true }], description: 'Set relay bot token (admin)', ai: false },
    { name: 'fulfillment.token.status', params: [], returns_schema: [
        { name: 'hasToken',      type: 'boolean', required: true },
        { name: 'sub',           type: 'string' },
        { name: 'expiresAt',     type: 'number' },
        { name: 'ttlMs',         type: 'number' },
        { name: 'lastRefreshAt', type: 'number' },
        { name: 'needsRotation', type: 'boolean' },
        { name: 'expired',       type: 'boolean' },
    ], description: 'Get relay bot token status (admin)', ai: false },
    { name: 'fulfillment.token.clear',  params: [], returns_schema: [{ name: 'ok', type: 'boolean', required: true }], description: 'Clear relay bot token (admin)', ai: false },
];

module.exports = methods;
