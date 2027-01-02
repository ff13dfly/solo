/**
 * User Service Capability Registry (Introspection)
 *
 * @why Defines the "Surface Area" of the service. The Router fetches this
 *      during handshake to populate the global method map.
 * @attention
 *   1. `ai: true` flags indicate methods exposed for autonomous AI invocation.
 *   2. `public: true` allows the Router to bypass strict permission checks (e.g., for login).
 *
 * --- RETURN CONTRACT VOCABULARY (returns_schema) ---
 *
 * `returns` (flat key list) stays as the legacy AI-discovery hint the Router advertises.
 * `returns_schema` is the typed, machine-checkable contract (library/contract.js dialect,
 * same rule-items as `params`) — what the return-contract test asserts and what
 * orchestration/AI binds against. Each item is { name, type?, required? }; `required:true`
 * ONLY for keys present (and non-null) on EVERY non-throwing code path. Nullable/conditional
 * keys carry a `type` but are NOT required. Derived from, and verified against, the actual
 * handlers in ../logic/*.js + the shaping in ../index.js — the handler is the source of truth.
 *
 * The legacy `returns` arrays were largely ASPIRATIONAL (declared fields the code never
 * emits). They have been corrected to be a strict subset of returns_schema (the repo
 * well-formedness sweep enforces returns ⊆ returns_schema — no drift). Where the code itself
 * is wrong (a declared-but-never-computed field, a non-uniform sibling shape, a bare-array
 * provider) the DECLARATION is made honest about today's behaviour and the bug is recorded in
 * the contract audit, NOT silently "declared away".
 */

// --- USER PROFILE RETURN (user.profile = getProfile) ---
// getProfile returns the stored user record minus salt/hash, with `id` re-stamped. The
// always-written-at-register keys are required; role/last/deletedAt appear only after
// role.assign / login / soft-delete and are therefore conditional. NOTE: there is NO
// `username` field — the login handle is stored as `name` (the legacy returns lied).
const USER_PROFILE_RETURN = [
    { name: 'id',        type: 'string',  required: true },
    { name: 'name',      type: 'string',  required: true },   // the login handle (NOT `username`)
    { name: 'email',     type: 'string'  },                   // '' when unset (a required-string rule forbids blank)
    { name: 'phone',     type: 'string'  },                   // '' when unset
    { name: 'lang',      type: 'string',  required: true },
    { name: 'way',       type: 'number',  required: true },
    { name: 'permit',    type: 'object'  },                   // redacted when read by internal system.* bot
    { name: 'devices',   type: 'object'  },                   // redacted when read by internal system.* bot
    { name: 'status',    type: 'string',  required: true },   // ACTIVE | DELETED
    { name: 'categories',type: 'object',  required: true },
    { name: 'meta',      type: 'object',  required: true },
    { name: 'createdAt', type: 'string',  required: true },   // ISO string
    { name: 'updatedAt', type: 'string',  required: true },   // ISO string
    { name: 'role',             type: 'string'  },            // only after role.assign/login
    { name: 'last',             type: 'string'  },            // only after a login
    { name: 'deletedAt',        type: 'string'  },            // only after soft-delete
    { name: 'slidingSession',   type: 'boolean' },            // opt-in throttled sliding renewal (admin)
    { name: 'maxSessionAgeSec', type: 'number'  },            // optional max session age cap in seconds
];

// --- CATEGORY RETURN (library/category create|update|get all return the stored doc) ---
const CATEGORY_RETURN = [
    { name: 'key',       type: 'string',  required: true },
    { name: 'type',      type: 'string',  required: true },   // LIST | TREE
    { name: 'scope',     type: 'string',  required: true },   // LOCAL | GLOBAL
    { name: 'desc',      type: 'string'  },                   // defaults to '' (a required-string rule forbids blank)
    { name: 'meta',      type: 'object',  required: true },
    { name: 'items',     type: 'array',   required: true },
    { name: 'status',    type: 'string',  required: true },   // ACTIVE | DELETED
    { name: 'createdAt', type: 'number',  required: true },   // Date.now() ms
    { name: 'updatedAt', type: 'number',  required: true },
];

// --- CATEGORY ITEM RETURN (addItem returns the freshly-built item) ---
const CATEGORY_ITEM_RETURN = [
    { name: 'id',        type: 'string',  required: true },
    { name: 'label',     type: 'object',  required: true },   // { zh, en } (or {})
    { name: 'desc',      type: 'string'  },                   // defaults to '' (a required-string rule forbids blank)
    { name: 'parentId',  type: 'string'  },                   // null by default → not required
    { name: 'meta',      type: 'object'  },                   // null by default → not required
    { name: 'createdAt', type: 'number',  required: true },
    { name: 'updatedAt', type: 'number'  },                   // only present after an update
];

// --- BOT RETURN (bot.get returns the stored bot record) ---
const BOT_RETURN = [
    { name: 'id',        type: 'string',  required: true },
    { name: 'name',      type: 'string',  required: true },
    { name: 'type',      type: 'string',  required: true },   // 'bot'
    { name: 'botClass',  type: 'string'  },                   // 'internal' | 'integrator' (default 'internal')
    { name: 'hash',      type: 'string'  },                   // always null for bots → not required
    { name: 'permit',    type: 'object',  required: true },
    { name: 'desc',      type: 'string'  },                   // defaults to '' (a required-string rule forbids blank)
    { name: 'createdAt', type: 'string',  required: true },   // ISO string
    { name: 'status',    type: 'string',  required: true },   // ACTIVE | SUSPENDED
    { name: 'updatedAt', type: 'string'  },                   // only after an update/suspend/resume
];

// --- ROLE RETURN (role.get returns the stored role doc) ---
const ROLE_RETURN = [
    { name: 'id',          type: 'string', required: true },  // the role name
    { name: 'scope',       type: 'string', required: true },  // internal | external | both
    { name: 'name',        type: 'string', required: true },
    { name: 'services',    type: 'object', required: true },
    { name: 'constraints', type: 'object', required: true },
    { name: 'createdAt',   type: 'string', required: true },
    { name: 'updatedAt',   type: 'string', required: true },
];

// --- PASSPORT RETURN (passport.get returns the entity + its device ids) ---
// `role` is conditional (null when PENDING or when authority routes via `bot` instead of `role`).
const PASSPORT_RETURN = [
    { name: 'id',        type: 'string',  required: true },   // the anchor
    { name: 'role',      type: 'string'  },                   // null when PENDING or bot-routed
    { name: 'bot',       type: 'string'  },                   // set when routed to defaultBot
    { name: 'app',       type: 'string'  },                   // null when unset → not required
    { name: 'name',      type: 'string',  required: true },
    { name: 'meta',      type: 'object',  required: true },
    { name: 'status',    type: 'string',  required: true },   // ACTIVE | DISABLED | PENDING
    { name: 'createdAt', type: 'string',  required: true },
    { name: 'updatedAt', type: 'string',  required: true },
    { name: 'devices',   type: 'array',   required: true },   // device ids only (no secrets)
];

// --- REGISTERED RPC METHODS ---

module.exports = [
    // 0 Dots
    { name: 'ping', params: [], returns: ['status', 'service', 'version', 'uptime'], description: 'Check service health', ai: false },

    // 1 Dot
    // register actually returns { success, uid } — NOT the [id,email,name,username,status] the legacy decl claimed.
    // salt/hash were CONSUMED but never DECLARED: omitting them made the service mint a random
    // credential nobody holds, and since plaintext passwords cannot be recovered, that account could
    // never log in without an admin reset — while register still answered { success: true, uid }.
    // Now declared AND required, so the perimeter rejects it instead of minting garbage.
    // docs/feedback/done/operator-onboarding-three-silent-traps.md §一
    { name: 'user.register', params: [{ name: 'name', type: 'string', required: true, maxLength: 128 }, { name: 'salt', type: 'string', required: true, maxLength: 128, description: 'Client-generated random salt (hex). Kept so the client can recompute hash at login.' }, { name: 'hash', type: 'string', required: true, maxLength: 256, description: 'Client-computed password hash bound to salt — the server never sees the password and CANNOT recover it (replacement requires user.password.reset). See router GUIDE §2b for the exact derivation.' }, { name: 'email', type: 'string', maxLength: 254, pattern: 'email' }, { name: 'phone', type: 'string', maxLength: 32, pattern: 'phone' }], returns: ['success', 'uid'], returns_schema: [{ name: 'success', type: 'boolean', required: true }, { name: 'uid', type: 'string', required: true }], description: 'Register new user. salt + hash are mandatory and client-computed (see router GUIDE §2b) — plaintext passwords cannot be recovered (replacement requires user.password.reset).', ai: true, public: true },
    { name: 'user.login.request', params: [{ name: 'name', type: 'string', required: true, maxLength: 128 }], returns: ['challenge', 'salt', 'iterations'], returns_schema: [{ name: 'challenge', type: 'string', required: true }, { name: 'salt', type: 'string', required: true }, { name: 'iterations', type: 'number', required: true }], description: 'Step 1 of login: get challenge', ai: false, public: true },
    { name: 'user.login.verify', params: [{ name: 'name', type: 'string', required: true, maxLength: 128 }, { name: 'challenge', type: 'string', maxLength: 512 }, { name: 'response', type: 'string', maxLength: 512 }, { name: 'deviceId', type: 'string', maxLength: 64, pattern: 'id' }], returns: ['success', 'token', 'uid', 'permit', 'categories'], returns_schema: [{ name: 'success', type: 'boolean', required: true }, { name: 'token', type: 'string', required: true }, { name: 'uid', type: 'string', required: true }, { name: 'permit', type: 'object', required: true }, { name: 'categories', type: 'object', desc: 'tier axis (categories.POWER gates portal access) — surfaced at auth so the caller can read its OWN tier without a permit-gated user.profile call' }], description: 'Step 2: verify and get token', ai: false, public: true },
    { name: 'user.session.logout', params: [{ name: 'all', type: 'boolean', description: 'When true, revokes all live sessions of the authenticated caller; default false revokes only the current bearer token' }, { name: 'token', type: 'string', maxLength: 128, description: 'Optional explicit session token to revoke (must belong to the authenticated caller)' }], returns: ['success', 'uid', 'revoked'], returns_schema: [{ name: 'success', type: 'boolean', required: true }, { name: 'uid', type: 'string', required: true }, { name: 'revoked', type: 'number', required: true }], description: 'Self-service logout: atomically deletes the current session token (or all caller sessions when all:true) from Redis', ai: false, public: true },
    { name: 'user.session.status', params: [{ name: 'uids', type: 'array', description: 'Array of user UIDs to inspect (uids + names deduplicated total <= 100)' }, { name: 'names', type: 'array', description: 'Array of usernames to inspect (uids + names deduplicated total <= 100)' }], returns: ['items'], returns_schema: [{ name: 'items', type: 'array', required: true }], description: 'Read-only, desensitized active session counts and TTL bounds for target accounts (admin or delegated service bot)', ai: false, public: false },
    { name: 'user.principal.resolve', params: [{ name: 'uids', type: 'array', required: true, description: 'Array of principal UIDs (internal users, system.* bots, or passport anchors; max 100)' }], returns: ['items'], returns_schema: [{ name: 'items', type: 'array', required: true }], description: 'Batch read-only, desensitized resolution of principal display name, kind, botClass, and status (admin or delegated service bot)', ai: false, public: false },
    { name: 'user.password.reset', params: [{ name: 'uid', type: 'string', required: true, maxLength: 64, pattern: 'id', description: 'Target user UID' }, { name: 'salt', type: 'string', required: true, maxLength: 128, description: 'New client-generated random salt (hex)' }, { name: 'hash', type: 'string', required: true, maxLength: 256, description: 'New client-computed password hash bound to salt' }], returns: ['success', 'uid', 'revoked'], returns_schema: [{ name: 'success', type: 'boolean', required: true }, { name: 'uid', type: 'string', required: true }, { name: 'revoked', type: 'number', required: true }], description: 'Atomically reset a user salt + hash, clear device fingerprints, and revoke all live sessions (admin, self, or permit-authorized non-admin operator for non-admin targets)', ai: false, public: false },
    { name: 'user.profile', params: [{ name: 'uid', type: 'string', required: true, maxLength: 64, pattern: 'id' }], returns: ['id', 'email', 'name', 'role', 'status', 'categories', 'createdAt'], returns_schema: USER_PROFILE_RETURN, description: 'Get user profile (permit-gated + handler guard: self, admin, or internal system.* bot with permit/devices redacted; own tier is already surfaced by user.login.verify)', ai: true, public: false },
    // stats() returns { active, total } — `deleted` is NEVER computed (legacy decl lied; see contract audit).
    { name: 'user.account.status', params: [], returns: ['total', 'active'], returns_schema: [{ name: 'active', type: 'number', required: true }, { name: 'total', type: 'number', required: true }], description: 'Get user statistics', ai: true },
    // list() returns records under `users`, NOT `items` (legacy decl lied).
    // limit/offset is the fleet standard (autocheck/static/param-conventions.js is the
    // authoritative table); page/pageSize is the legacy dialect portal/system still sends, and
    // logic/user.js folds both through library/pagination.js. limit / keyword were accepted by
    // the handler all along but never declared — undeclared params are invisible to the Router's
    // capability catalog, so an AI agent reading `methods` could neither page nor search.
    // The RETURN keys stay page/pageSize (portal reads result.pageSize) — that's a separate change.
    { name: 'user.account.list', params: [{ name: 'includeDeleted', type: 'boolean' }, { name: 'keyword', type: 'string', maxLength: 256 }, { name: 'limit', type: 'number' }, { name: 'offset', type: 'number' }, { name: 'page', type: 'number' }, { name: 'pageSize', type: 'number' }], returns: ['users', 'total', 'page', 'pageSize'], returns_schema: [{ name: 'users', type: 'array', required: true }, { name: 'total', type: 'number', required: true }, { name: 'page', type: 'number', required: true }, { name: 'pageSize', type: 'number', required: true }], description: 'List users, paginated (prefer limit/offset) + optional keyword search (admin or delegated)', ai: true },
    { name: 'user.account.update', params: [{ name: 'uid', type: 'string', required: true, maxLength: 64, pattern: 'id' }, { name: 'categories', type: 'object' }, { name: 'lang', type: 'string', maxLength: 64 }, { name: 'email', type: 'string', maxLength: 254, pattern: 'email' }, { name: 'phone', type: 'string', maxLength: 32, pattern: 'phone' }, { name: 'meta', type: 'object' }, { name: 'slidingSession', type: 'boolean', description: 'Admin only: allow throttled sliding session renewal for long-lived service/node accounts without elevating privilege' }, { name: 'maxSessionAgeSec', type: 'number', description: 'Admin only: optional hard upper bound in seconds for sliding session age (null to clear, >= 3600)' }], returns: ['success', 'uid'], returns_schema: [{ name: 'success', type: 'boolean', required: true }, { name: 'uid', type: 'string', required: true }, { name: 'categories', type: 'object' }, { name: 'meta', type: 'object' }, { name: 'slidingSession', type: 'boolean' }, { name: 'maxSessionAgeSec', type: 'number' }], description: 'Update user profile (categories, lang, email/phone contact, meta, and admin-only slidingSession policy)', ai: true },
    // remove returns { success, id } normally, or { success, message } on the already-deleted early-return → only `success` is universal.
    { name: 'user.account.remove', params: [{ name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id' }], returns: ['success', 'revoked'], returns_schema: [{ name: 'success', type: 'boolean', required: true }, { name: 'id', type: 'string' }, { name: 'message', type: 'string' }, { name: 'revoked', type: 'number', required: true }], description: 'Soft delete user + revoke its live sessions (Admin only)', ai: false },
    // restore returns { success } (already-active early-return) or { success, id } → only `success` is universal.
    { name: 'user.account.restore', params: [{ name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id' }], returns: ['success'], returns_schema: [{ name: 'success', type: 'boolean', required: true }, { name: 'id', type: 'string' }], description: 'Restore deleted user (Admin only)', ai: false },
    { name: 'user.account.check', params: [{ name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id' }], returns: ['canDestroy'], returns_schema: [{ name: 'canDestroy', type: 'boolean', required: true }], description: 'Check if user can be permanently deleted', ai: false },
    { name: 'user.account.destroy', params: [{ name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id' }], returns: ['success', 'id', 'revoked'], returns_schema: [{ name: 'success', type: 'boolean', required: true }, { name: 'id', type: 'string', required: true }, { name: 'revoked', type: 'number', required: true }], description: 'Permanently delete user + revoke its live sessions', ai: false },

    // 2 Dots
    { name: 'user.permit.update', params: [{ name: 'uid', type: 'string', required: true, maxLength: 64, pattern: 'id' }, { name: 'permit', type: 'object' }], returns: ['success', 'uid'], returns_schema: [{ name: 'success', type: 'boolean', required: true }, { name: 'uid', type: 'string', required: true }], description: 'Update user permissions (Admin only)', ai: true },
    { name: 'user.permit.get', params: [{ name: 'uid', type: 'string', required: true, maxLength: 128 }], returns: ['uid', 'permit'], returns_schema: [{ name: 'uid', type: 'string', required: true }, { name: 'permit', type: 'object', required: true }], description: 'Get user or bot permissions (admin or self)', ai: true },
    { name: 'user.permit.batch', params: [{ name: 'permits', type: 'array' }], returns: ['results'], returns_schema: [{ name: 'results', type: 'array', required: true }], description: 'Batch update permissions (Admin only)', ai: true },
    // category.create/delete reserve/delete in the Router first (outbound RPC) — return shapes are static-derived.
    { name: 'user.category.create', params: [{ name: 'key', type: 'string', required: true, maxLength: 64 }, { name: 'type', type: 'string', maxLength: 16 }, { name: 'scope', type: 'string', maxLength: 16 }, { name: 'desc', type: 'string', maxLength: 512 }, { name: 'items', type: 'array' }, { name: 'meta', type: 'object' }], returns: ['key', 'type', 'scope', 'status'], returns_schema: CATEGORY_RETURN, description: 'Create category', ai: true },
    { name: 'user.category.update', params: [{ name: 'key', type: 'string', required: true, maxLength: 64 }, { name: 'type', type: 'string', maxLength: 16 }, { name: 'desc', type: 'string', maxLength: 512 }, { name: 'meta', type: 'object' }], returns: ['key', 'type', 'scope', 'status'], returns_schema: CATEGORY_RETURN, description: 'Update category metadata', ai: true },
    { name: 'user.category.delete', params: [{ name: 'key', type: 'string', required: true, maxLength: 64 }], returns: ['success'], returns_schema: [{ name: 'success', type: 'boolean', required: true }], description: 'Delete category', ai: true },
    // category.list returns a BARE top-level array — NOT { items, total }. The flat object-key
    // dialect cannot express a top-level array, so NO returns_schema is declared (see contract audit).
    { name: 'user.category.list', params: [{ name: 'includeDeleted', type: 'boolean' }], description: 'List categories', ai: true },
    { name: 'user.category.get', params: [{ name: 'key', type: 'string', required: true, maxLength: 64 }], returns: ['key', 'type', 'scope', 'items', 'status'], returns_schema: CATEGORY_RETURN, description: 'Get category details', ai: true },

    // 3 Dots
    { name: 'user.category.item.add', params: [{ name: 'key', type: 'string', required: true, maxLength: 64 }, { name: 'id', type: 'string', maxLength: 64, pattern: 'id' }, { name: 'label', type: 'object', description: 'Localized label map, e.g. { zh, en }' }, { name: 'desc', type: 'string', maxLength: 512 }, { name: 'parentId', type: 'string', maxLength: 64 }, { name: 'meta', type: 'object' }], returns: ['id', 'label', 'createdAt'], returns_schema: CATEGORY_ITEM_RETURN, description: 'Add item to category', ai: true },
    // getItem reads the whole category and returns the single matching item (same shape as item.add).
    { name: 'user.category.item.get', params: [{ name: 'key', type: 'string', required: true, maxLength: 64 }, { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id' }], returns: ['id', 'label', 'createdAt'], returns_schema: CATEGORY_ITEM_RETURN, description: 'Get a single category item', ai: true },
    // updateItem returns the (possibly legacy-shaped) stored item — only `id` is guaranteed present.
    { name: 'user.category.item.update', params: [{ name: 'key', type: 'string', required: true, maxLength: 64 }, { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id' }, { name: 'label', type: 'object', description: 'Localized label map, e.g. { zh, en }' }, { name: 'desc', type: 'string', maxLength: 512 }, { name: 'parentId', type: 'string', maxLength: 64 }, { name: 'meta', type: 'object' }], returns: ['id'], returns_schema: [{ name: 'id', type: 'string', required: true }, { name: 'label', type: 'object' }, { name: 'desc', type: 'string' }, { name: 'parentId', type: 'string' }, { name: 'meta', type: 'object' }, { name: 'createdAt', type: 'number' }, { name: 'updatedAt', type: 'number' }], description: 'Update category item', ai: true },
    { name: 'user.category.item.remove', params: [{ name: 'key', type: 'string', required: true, maxLength: 64 }, { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id' }], returns: ['success'], returns_schema: [{ name: 'success', type: 'boolean', required: true }], description: 'Remove item from category', ai: true },

    // Bot Account Management (admin only, ai: false — not exposed to AI/capability discovery; bot uids have format system.<name> up to 71 chars)
    { name: 'user.bot.create', params: [{ name: 'uid', type: 'string', required: true, maxLength: 71 }, { name: 'permit', type: 'object' }, { name: 'desc', type: 'string', maxLength: 4000 }, { name: 'botClass', type: 'string', maxLength: 32, description: 'Bot classification: "internal" (default) or "integrator" (external PoLP integrator)' }], returns: ['id'], returns_schema: [{ name: 'id', type: 'string', required: true }], description: 'Create a passwordless bot account (admin)', ai: false },
    { name: 'user.bot.list', params: [], returns: ['items'], returns_schema: [{ name: 'items', type: 'array', required: true }], description: 'List all bot accounts (admin)', ai: false },
    { name: 'user.bot.get', params: [{ name: 'uid', type: 'string', required: true, maxLength: 71 }], returns: ['id', 'permit', 'desc', 'createdAt', 'status'], returns_schema: BOT_RETURN, description: 'Get bot account details (admin)', ai: false },
    { name: 'user.bot.update', params: [{ name: 'uid', type: 'string', required: true, maxLength: 71 }, { name: 'permit', type: 'object' }, { name: 'desc', type: 'string', maxLength: 4000 }, { name: 'botClass', type: 'string', maxLength: 32, description: 'Bot classification: "internal" or "integrator"' }], returns: ['id'], returns_schema: [{ name: 'id', type: 'string', required: true }], description: 'Update bot account permit, description, or botClass (admin)', ai: false },
    { name: 'user.bot.delete', params: [{ name: 'uid', type: 'string', required: true, maxLength: 71 }], returns: ['id', 'revoked'], returns_schema: [{ name: 'id', type: 'string', required: true }, { name: 'revoked', type: 'number', required: true }], description: 'Delete a bot account + revoke its live sessions (admin)', ai: false },
    { name: 'user.bot.issue.token', params: [{ name: 'uid', type: 'string', required: true, maxLength: 71 }], returns: ['token', 'expiresAt'], returns_schema: [{ name: 'token', type: 'string', required: true }, { name: 'expiresAt', type: 'number', required: true }], description: 'Issue a session token for a bot account (admin)', ai: false },
    { name: 'user.bot.suspend', params: [{ name: 'uid', type: 'string', required: true, maxLength: 71 }], returns: ['id', 'status', 'revoked'], returns_schema: [{ name: 'id', type: 'string', required: true }, { name: 'status', type: 'string', required: true }, { name: 'revoked', type: 'number', required: true }], description: 'Reversibly suspend a bot: blocks refresh/issue, kills live sessions (admin)', ai: false },
    // resume returns { id, status } on both the no-op early-return and the normal path — no `revoked`.
    { name: 'user.bot.resume', params: [{ name: 'uid', type: 'string', required: true, maxLength: 71 }], returns: ['id', 'status'], returns_schema: [{ name: 'id', type: 'string', required: true }, { name: 'status', type: 'string', required: true }], description: 'Resume a suspended bot to ACTIVE; re-issue token to bring it back online (admin)', ai: false },
    // The public flag below is infra self-service, NOT a business grant. The Router's permit check
    // would otherwise require every bot permit to carry `user: ['user.token.refresh']`, and
    // the reference permit map (deploy/bot-permits.js) omitted it for a month: relay's
    // rotation heartbeat then fires every 10min against a Forbidden wall for the last 2h of
    // the token's life and the bot dies silently at TTL (steward 2026-09-07, 47 log lines
    // nobody read — docs/feedback/done/relay-token-lazy-refresh-dies-when-idle.md). Granting
    // no authority: tokenRefresh() keys off callerUid, so a caller can only ever renew ITS
    // OWN token; non-bot callers are rejected, and suspend/revoke still cut a bot off
    // (the ACTIVE gate lives inside tokenRefresh, not in the permit).
    { name: 'user.token.refresh', params: [], returns: ['token', 'expiresAt'], returns_schema: [{ name: 'token', type: 'string', required: true }, { name: 'expiresAt', type: 'number', required: true }], description: 'Refresh caller\'s own bot session token (bot accounts only)', ai: false, public: true },
    { name: 'user.token.revoke', params: [{ name: 'uid', type: 'string', required: true, maxLength: 128 }], returns: ['uid', 'revoked'], returns_schema: [{ name: 'uid', type: 'string', required: true }, { name: 'revoked', type: 'number', required: true }], description: 'Revoke all live session tokens of a uid — internal users, bots and passports (admin or delegated for non-admin accounts)', ai: false },

    // Roles (authority.md) — named permit templates for internal users + external passports (ai: false)
    // set returns the COMPACT { role, scope } (NOT the full role doc) — distinct from get below.
    { name: 'user.role.set', params: [{ name: 'role', type: 'string', required: true, maxLength: 64 }, { name: 'services', type: 'object' }, { name: 'ownerField', type: 'string', maxLength: 64 }, { name: 'constraints', type: 'object' }, { name: 'scope', type: 'string', maxLength: 64 }, { name: 'name', type: 'string', maxLength: 128 }], returns: ['role', 'scope'], returns_schema: [{ name: 'role', type: 'string', required: true }, { name: 'scope', type: 'string', required: true }], description: 'Define/update a role (named permit template) (admin)', ai: false },
    { name: 'user.role.list', params: [], returns: ['items'], returns_schema: [{ name: 'items', type: 'array', required: true }], description: 'List roles (permit-gated)', ai: false },
    { name: 'user.role.get', params: [{ name: 'role', type: 'string', required: true, maxLength: 64 }], returns: ['id', 'scope', 'services', 'constraints'], returns_schema: ROLE_RETURN, description: 'Get a role (permit-gated)', ai: false },
    { name: 'user.role.assign', params: [{ name: 'uid', type: 'string', required: true, maxLength: 64, pattern: 'id' }, { name: 'role', type: 'string', required: true, maxLength: 64 }], returns: ['uid', 'role'], returns_schema: [{ name: 'uid', type: 'string', required: true }, { name: 'role', type: 'string', required: true }], description: "Materialize a role's permit onto an internal user (admin or delegated)", ai: false },

    // External principals (passport) — manageable entity + auth bridge (authority.md, ai: false)
    { name: 'user.passport.register', params: [{ name: 'anchor', type: 'string', required: true, maxLength: 128 }, { name: 'role', type: 'string', maxLength: 64 }, { name: 'app', type: 'string', maxLength: 64 }, { name: 'deviceId', type: 'string', maxLength: 64, pattern: 'id' }, { name: 'deviceToken', type: 'string', maxLength: 512 }, { name: 'name', type: 'string', maxLength: 128 }, { name: 'meta', type: 'object' }], returns: ['anchor', 'role', 'deviceId', 'status'], returns_schema: [{ name: 'anchor', type: 'string', required: true }, { name: 'role', type: 'string', required: true }, { name: 'bot', type: 'string' }, { name: 'app', type: 'string' }, { name: 'deviceId', type: 'string', required: true }, { name: 'status', type: 'string', required: true }], description: 'Onboard/update an external principal (binds role, optional app) + register a device (permit-gated)', ai: false },
    { name: 'user.passport.list', params: [{ name: 'app', type: 'string', maxLength: 64 }], returns: ['items'], returns_schema: [{ name: 'items', type: 'array', required: true }], description: 'List external principals (optionally by app) (permit-gated)', ai: false },
    { name: 'user.passport.get', params: [{ name: 'anchor', type: 'string', required: true, maxLength: 128 }], returns: ['id', 'role', 'status', 'devices'], returns_schema: PASSPORT_RETURN, description: 'Get an external principal + its device ids (permit-gated)', ai: false },
    { name: 'user.passport.disable', params: [{ name: 'anchor', type: 'string', required: true, maxLength: 128 }], returns: ['anchor', 'status', 'revoked'], returns_schema: [{ name: 'anchor', type: 'string', required: true }, { name: 'status', type: 'string', required: true }, { name: 'revoked', type: 'number', required: true }], description: 'Disable an external principal + revoke its live sessions (permit-gated)', ai: false },
    { name: 'user.passport.verify', params: [{ name: 'anchor', type: 'string', required: true, maxLength: 128 }, { name: 'deviceId', type: 'string', maxLength: 64, pattern: 'id' }, { name: 'deviceToken', type: 'string', maxLength: 512 }], returns: ['token', 'expiresAt', 'anchor', 'role'], returns_schema: [{ name: 'token', type: 'string', required: true }, { name: 'expiresAt', type: 'number', required: true }, { name: 'anchor', type: 'string', required: true }, { name: 'role', type: 'string' }, { name: 'bot', type: 'string' }], description: 'External user authenticates with a device token; role/bot read from the entity, returns a restricted session', ai: false, public: true },
    // Self-service issuance (spec-passport-self-issuance.md §4) — PUBLIC, fail-closed via config.passport.issuance.
    { name: 'user.passport.otp.request', params: [{ name: 'anchor', type: 'string', required: true, maxLength: 128 }, { name: 'channel', type: 'string', required: true, maxLength: 16 }, { name: 'app', type: 'string', maxLength: 64 }], returns: ['status'], returns_schema: [{ name: 'status', type: 'string', required: true }, { name: 'devCode', type: 'string' }], description: 'Self-service: request an OTP proving anchor ownership (email/sms via gateway); anti-enumeration uniform response; gated by config.passport.issuance', ai: false, public: true },
    { name: 'user.passport.otp.verify', params: [{ name: 'anchor', type: 'string', required: true, maxLength: 128 }, { name: 'otp', type: 'string', required: true, maxLength: 16 }, { name: 'channel', type: 'string', maxLength: 16 }, { name: 'app', type: 'string', maxLength: 64 }, { name: 'name', type: 'string', maxLength: 128 }, { name: 'meta', type: 'object' }], returns: ['anchor'], returns_schema: [{ name: 'anchor', type: 'string', required: true }, { name: 'deviceToken', type: 'string' }, { name: 'deviceId', type: 'string' }, { name: 'role', type: 'string' }, { name: 'bot', type: 'string' }, { name: 'status', type: 'string' }], description: 'Self-service: verify OTP → issue device token (otp mode) or land PENDING (pending mode); role/bot = config defaultBot/defaultRole, never client-supplied', ai: false, public: true },
    { name: 'user.passport.device.issue', params: [{ name: 'anchor', type: 'string', required: true, maxLength: 128 }, { name: 'app', type: 'string', maxLength: 64 }, { name: 'name', type: 'string', maxLength: 128 }, { name: 'meta', type: 'object' }], returns: ['deviceToken', 'deviceId', 'anchor'], returns_schema: [{ name: 'deviceToken', type: 'string', required: true }, { name: 'deviceId', type: 'string', required: true }, { name: 'anchor', type: 'string', required: true }, { name: 'role', type: 'string' }, { name: 'bot', type: 'string' }], description: 'Identity-line: device-anchor TOFU issuance (no OTP); routes to the app default bot/role; gated by config.passport.issuance=device', ai: false, public: true },
    { name: 'user.passport.upgrade', params: [{ name: 'anchor', type: 'string', required: true, maxLength: 128 }, { name: 'deviceId', type: 'string', required: true, maxLength: 64, pattern: 'id' }, { name: 'deviceToken', type: 'string', required: true, maxLength: 512 }, { name: 'newAnchor', type: 'string', required: true, maxLength: 128 }, { name: 'otp', type: 'string', required: true, maxLength: 16 }, { name: 'channel', type: 'string', maxLength: 16 }, { name: 'name', type: 'string', maxLength: 128 }, { name: 'meta', type: 'object' }], returns: ['anchor', 'deviceToken', 'deviceId'], returns_schema: [{ name: 'anchor', type: 'string', required: true }, { name: 'deviceToken', type: 'string', required: true }, { name: 'deviceId', type: 'string', required: true }, { name: 'role', type: 'string' }, { name: 'bot', type: 'string' }, { name: 'upgradedFrom', type: 'string' }], description: 'Identity-line: upgrade a device-anchor passport to an email/phone anchor (carries role/bot/meta); needs device proof AND newAnchor OTP', ai: false, public: true },

    // Signing keys (VERSION.md §3.2) — approval sign-off. generate/sign self-only; password never stored.
    // generate also returns `createdAt` (the legacy decl omitted it).
    { name: 'user.key.generate', params: [{ name: 'password', type: 'string', required: true, maxLength: 512 }], returns: ['uid', 'publicKey'], returns_schema: [{ name: 'uid', type: 'string', required: true }, { name: 'publicKey', type: 'string', required: true }, { name: 'createdAt', type: 'number', required: true }], description: 'Generate/re-provision your Ed25519 signing keypair (private key password-encrypted, self-only)', ai: false },
    // sign also returns uid + digest alongside signature + publicKey (the legacy decl omitted them).
    { name: 'user.key.sign', params: [{ name: 'uid', type: 'string', maxLength: 64, pattern: 'id' }, { name: 'digest', type: 'string', required: true, maxLength: 128 }, { name: 'password', type: 'string', required: true, maxLength: 512 }], returns: ['signature', 'publicKey'], returns_schema: [{ name: 'uid', type: 'string', required: true }, { name: 'digest', type: 'string', required: true }, { name: 'signature', type: 'string', required: true }, { name: 'publicKey', type: 'string', required: true }], description: 'Sign a hex digest as yourself (uid defaults to your session; rate-limited, self-only)', ai: false },
    // getPublic returns uid + status too; publicKey is null when the uid has no key → NOT required.
    { name: 'user.key.public', params: [{ name: 'uid', type: 'string', required: true, maxLength: 64, pattern: 'id' }], returns: ['publicKey', 'history'], returns_schema: [{ name: 'uid', type: 'string', required: true }, { name: 'publicKey', type: 'string' }, { name: 'status', type: 'string', required: true }, { name: 'history', type: 'array', required: true }], description: 'Get a uid public key + retired-key history (for verifying signatures)', ai: false },
    // status returns uid too; publicKey null when no key → NOT required.
    { name: 'user.key.status', params: [{ name: 'uid', type: 'string', maxLength: 64, pattern: 'id' }], returns: ['hasKey'], returns_schema: [{ name: 'uid', type: 'string', required: true }, { name: 'hasKey', type: 'boolean', required: true }, { name: 'publicKey', type: 'string' }], description: 'Whether a uid has an active signing key (uid defaults to your session)', ai: false },
    // revoke returns { uid, revoked:false, reason } on the no-key path, { uid, revoked:true } otherwise — reason conditional.
    { name: 'user.key.revoke', params: [{ name: 'uid', type: 'string', required: true, maxLength: 64, pattern: 'id' }], returns: ['uid', 'revoked'], returns_schema: [{ name: 'uid', type: 'string', required: true }, { name: 'revoked', type: 'boolean', required: true }, { name: 'reason', type: 'string' }], description: 'Admin: retire a uid signing key (forgot-password recovery)', ai: false },

    { name: 'methods', params: [], description: 'Get method definitions', returns: ['methods', 'description'], ai: false },
    { name: 'entities', params: [], description: 'Get entity definitions', returns: ['entities'], ai: false }
];
