const { STATUS } = require('../../../library/constants');

/**
 * Entity Schema Definitions
 * @why Consumed by the Router and Portal to understand data shapes,
 *      drive generic UI rendering, and enable AI entity extraction.
 */

module.exports = {
    'instance': {
        description: 'A fulfillment lifecycle record tracking an order from creation to close',
        softDelete: false,
        fields: {
            'id':             { type: 'string',   description: 'Instance ID (e.g. FL-20260312-0001 or FL-INV-20261206-0001)', required: true },
            'sourceId':       { type: 'string',   description: 'Source order ID', required: true },
            'profileId':      { type: 'string',   description: 'Applied fulfillment profile ID', required: true },
            'state': {
                type: 'string',
                required: true,
                description: 'Current lifecycle state. States are defined per Profile — any uppercase string is valid. System-reserved: DRAFT (initial state on create), CANCELLED (conventional terminal state).'
            },
            'prevState':      { type: 'string',   description: 'Previous state before last transition' },
            'stateChangedAt': { type: 'datetime', description: 'Timestamp of last state change' },
            'createdAt':      { type: 'datetime', description: 'Creation timestamp' },
            'createdBy':         { type: 'string',   description: 'User who created the instance' },
            'suspension':        { type: 'object',   description: 'Active ASSIST_REQUIRED breakpoint frame { blockedState, suspendState, reasonCode, reason, checkpoint, aiSuggestion, suspendedAt, cascadedFrom? }' },
            'pending_callbacks': { type: 'array',    description: 'Active single-use capability callback tokens awaiting external RPA/webhook completion' },
            'firedOnce':         { type: 'object',   description: 'Engine-managed v1.8 irreversible once-action lock ledger { [onceKey]: { transitionId, event, at } }' },
            'activeKey':         { type: 'object',   description: 'Engine-managed v1.8 frozen business uniqueness key { rawKey, indexKey }' },
            'lane':              { type: 'object',   description: 'Engine-managed v1.8 shared resource lane state { namespace, scope, status, grantedAt?, queuedAt?, position? }' },
            'assist':            { type: 'object',   description: 'Engine-managed v1.8 deterministic assist triage counters { autoResumes, byRule, lastDecision? }' },
            'barrierCheckins':   { type: 'array',    description: 'Engine-managed v1.8 in-process barrier_checkin audit/error trail' },
            'meta':              { type: 'object',   description: 'Free-form metadata updated per transition' },
            'history':           { type: 'array',    description: 'Ordered log of state transitions' }
        }
    },

    'profile': {
        description: 'State machine configuration template applied to fulfillment instances',
        softDelete: true,
        fields: {
            'id':           { type: 'string',   description: 'Profile unique key (e.g. standard_trade)', required: true },
            'name':         { type: 'string',   description: 'Human-readable profile name', required: true },
            'idPrefix':        { type: 'string',   description: 'Optional business ID prefix for instances created under this profile (e.g. FL-INV)' },
            'transitions':     { type: 'array',    description: 'Transition rules (JsonLogic conditions + prepare + evidence gates + actions)' },
            'meta_fields':     { type: 'array',    description: 'Declared metadata fields and optional read-only source definitions' },
            'stateTtls':       { type: 'object',   description: 'Per-state驻留超时配置 { STATE: { ttlMs, event, reason? } }' },
            'stateGuards':     { type: 'object',   description: 'Executable v1.8 state guards { STATE: { terminal?, nonRepeatable? } } (included in approvedDigest)' },
            'concurrency':     { type: 'object',   description: 'Executable v1.8 activeKey + cross-profile shared resource lane configuration (included in approvedDigest)' },
            'assistPolicy':    { type: 'object',   description: 'Executable v1.8 deterministic suspension triage & bounded auto-resume rules (included in approvedDigest)' },
            'indexMetaFields': { type: 'array',    description: 'Up to 8 scalar meta keys maintained in ZSET secondary indexes for O(log N + limit) metaFilter queries (excluded from approvedDigest)' },
            'state_meta':      { type: 'object',   description: 'UI-only presentation metadata { STATE: { label?, group?, terminal? } } (excluded from approvedDigest)' },
            'status':      { type: 'enum',     options: [STATUS.ACTIVE, STATUS.DELETED], description: 'Entity lifecycle status (soft-delete axis)' },
            'reviewState': { type: 'enum',     options: ['PENDING_REVIEW', 'APPROVED', 'REJECTED'], description: 'Governance review axis (submission lane). ABSENT for trusted direct-create profiles (immediately usable); set by profile.submit/approve/reject. Instances may only be created on an absent-or-APPROVED profile.' },
            'submittedBy': { type: 'string',   description: 'UID that submitted the profile for review (null for direct-create)' },
            'approvedDigest': { type: 'string', description: 'sha256 of the canonical executable definition (transitions + meta_fields + stateTtls + stateGuards + concurrency + assistPolicy) at approval time — binds the approval to the exact version. Cleared when executable fields are edited (which re-opens review).' },
            'createdAt':   { type: 'datetime', description: 'Creation timestamp' },
            'updatedAt':   { type: 'datetime', description: 'Last update timestamp' }
        }
    }
};
