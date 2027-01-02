/**
 * Storage Service Capability Registry (Introspection)
 * @why Defines the reachable methods for the Router.
 *
 * RETURN CONTRACTS (returns_schema) — the typed, machine-checkable contract
 * (library/contract.js dialect, same rule-items as `params`). What the
 * return-contract test asserts and what orchestration/AI binds output shapes to.
 * `returns` (flat string array) stays as the legacy AI-discovery hint the Router
 * advertises; it is kept ⊆ returns_schema (the well-formedness sweep enforces no drift).
 *
 * Verified against logic/asset.js + index.js (2026-06-18). Key facts the schemas encode:
 *  - upload returns { ...metadata, url, thumbnails } on BOTH the dedup short-circuit
 *    (line 243) and the fresh-mint path (line 294). metadata = { id, originalName,
 *    mimeType, sha256, size, key, path, owner, visibility, createdAt }. `url` is always
 *    a string (store.resolveUrl). `thumbnails` is `undefined` unless thumbnails.mode is
 *    'pregenerate' AND the asset is an image → present-but-conditional, NOT required.
 *    `owner` is a UID string OR null (unowned/legacy) → typed, NOT required.
 *    `createdAt` is an ISO-8601 STRING here (new Date().toISOString()), not a number.
 *  - get returns the raw stored metadata object (no url/thumbnails decoration). LEGACY
 *    records may carry only a subset (the authz suite seeds { id, sha256, key }), so only
 *    id + sha256 are guaranteed across every stored record → required; the rest are typed
 *    but not required (honest about thin legacy rows).
 *  - resolve → { url } always. delete → { deleted } (the id string) always.
 *  - list → { items, total } on BOTH the fast path and the applySearch path (search.js
 *    returns the same shape). multi → { items } (array of { id, url } | { id, url, error }).
 *  - thumbnail.rebuild → { processed, skipped, failed, total, errors } always (throws
 *    early if sharp missing or mode!='pregenerate', so on any RETURNING path all 5 present).
 */

// Stored asset metadata shape, reused by get. Only `id` is guaranteed non-null across EVERY
// stored record (`external` placeholder assets have `sha256: null` and `kind: 'external'`).
const ASSET_META = [
    { name: 'id',             type: 'string',  required: true },
    { name: 'sha256',         type: 'string' },   // null on kind === 'external' placeholders
    { name: 'kind',           type: 'string' },   // 'external' on placeholder rows
    { name: 'externalUrl',    type: 'string' },   // external URL on placeholder rows
    { name: 'sizeVerified',   type: 'boolean' },  // false on placeholder rows
    { name: 'originalName',   type: 'string' },
    { name: 'mimeType',       type: 'string' },
    { name: 'size',           type: 'number' },
    { name: 'key',            type: 'string' },
    { name: 'path',           type: 'string' },   // back-compat duplicate of key
    { name: 'owner',          type: 'string' },   // UID string OR null (unowned/legacy) — not required
    { name: 'visibility',     type: 'string' },   // 'public' | 'internal' | 'private' (legacy rows may omit)
    { name: 'delegateDelete', type: 'string' },   // optional UID allowed to delete on behalf of owner
    { name: 'expiresAt',      type: 'string' },   // optional ISO-8601 expiry timestamp (when uploaded with ttlSec)
    { name: 'createdAt',      type: 'string' },   // ISO-8601 string (not a number)
];

// upload result = freshly-minted (or deduped) metadata, decorated with url/thumbnails.
// id/sha256/size/url are present on every non-throwing path; the rest are structural
// metadata always written at birth, but owner is nullable and thumbnails is conditional.
const ASSET_UPLOAD = [
    { name: 'id',             type: 'string', required: true },
    { name: 'sha256',         type: 'string', required: true },
    { name: 'size',           type: 'number', required: true },
    { name: 'url',            type: 'string', required: true },   // store.resolveUrl(key) — always a string
    { name: 'originalName',   type: 'string' },
    { name: 'mimeType',       type: 'string' },
    { name: 'key',            type: 'string' },
    { name: 'path',           type: 'string' },
    { name: 'owner',          type: 'string' },   // null when unowned → typed, not required
    { name: 'visibility',     type: 'string' },
    { name: 'delegateDelete', type: 'string' },
    { name: 'expiresAt',      type: 'string' },
    { name: 'createdAt',      type: 'string' },   // ISO-8601 string
    { name: 'thumbnails',     type: 'object' },   // undefined unless mode='pregenerate' + image → not required
];

const ASSET_PRESIGN = [
    { name: 'ticket',        type: 'string',  required: true },
    { name: 'alreadyExists', type: 'boolean', required: true },
    { name: 'uploadUrl',     type: 'string' },    // null when alreadyExists: true (CAS instant dedup)
    { name: 'key',           type: 'string',  required: true },
    { name: 'contentType',   type: 'string',  required: true },
    { name: 'expiresAt',     type: 'string',  required: true },
];

// External placeholder (storage.asset.external): no bytes ⇒ sha256/key/path are null and
// `sizeVerified` is always false — the contract says "storage did not look".
const ASSET_EXTERNAL = [
    { name: 'id',           type: 'string',  required: true },
    { name: 'kind',         type: 'string',  required: true },   // always 'external'
    { name: 'externalUrl',  type: 'string',  required: true },
    { name: 'url',          type: 'string',  required: true },   // === externalUrl
    { name: 'originalName', type: 'string',  required: true },
    { name: 'mimeType',     type: 'string',  required: true },
    { name: 'size',         type: 'number' },                    // null when not declared
    { name: 'sizeVerified', type: 'boolean', required: true },   // always false
    { name: 'visibility',   type: 'string',  required: true },
    { name: 'createdAt',    type: 'string',  required: true },
];

module.exports = [
    {
        name: 'storage.asset.upload',
        params: [
            { name: 'file', type: 'string', required: true, maxLength: 5242880, desc: 'Base64 encoded file content' },
            { name: 'filename', type: 'string', maxLength: 128, desc: 'Original filename' },
            { name: 'mimeType', type: 'string', maxLength: 64, desc: 'MIME type' },
            { name: 'visibility', type: 'string', maxLength: 16, desc: 'public | internal | private (default: internal)' },
            { name: 'ttlSec', type: 'number', desc: 'Optional time-to-live in seconds (max 31536000) for temporary assets' },
            { name: 'delegateDelete', type: 'string', maxLength: 64, desc: 'Optional principal UID (user or system.* bot) permitted to delete this asset on behalf of owner' },
            { name: 'onBehalfOf', type: 'string', maxLength: 64, desc: 'Admin / system.* bot only: assign asset ownership to the originating caller UID' }
        ],
        returns: ['id', 'sha256', 'size', 'url'],
        returns_schema: ASSET_UPLOAD,
        description: 'Upload file and return CAS asset ID (records owner + visibility + optional ttlSec)',
        ai: true,
        public: false   // narrowed: writes need an authenticated owner (anon upload closed)
    },
    {
        name: 'storage.asset.presign',
        params: [
            { name: 'sha256', type: 'string', required: true, maxLength: 64, desc: '64-char hex SHA-256 of the raw file bytes' },
            { name: 'size', type: 'number', required: true, desc: 'Exact byte length of the file (1..134217728)' },
            { name: 'filename', type: 'string', maxLength: 128, desc: 'Original filename' },
            { name: 'mimeType', type: 'string', maxLength: 64, desc: 'MIME type (bound into the PUT signature)' },
            { name: 'visibility', type: 'string', maxLength: 16, desc: 'public | internal | private (default: internal)' },
            { name: 'ttlSec', type: 'number', desc: 'Optional time-to-live in seconds for temporary assets' },
            { name: 'delegateDelete', type: 'string', maxLength: 64, desc: 'Optional principal UID (user or system.* bot) permitted to delete this asset' },
            { name: 'onBehalfOf', type: 'string', maxLength: 64, desc: 'Admin / system.* bot only: assign asset ownership to the originating caller UID' }
        ],
        returns: ['ticket', 'alreadyExists', 'key', 'contentType', 'expiresAt'],
        returns_schema: ASSET_PRESIGN,
        description: 'Issue a presigned PUT URL + upload ticket for large binary assets (or CAS instant dedup if bytes already exist)',
        ai: false,
        public: false
    },
    {
        name: 'storage.asset.commit',
        params: [
            { name: 'ticket', type: 'string', required: true, maxLength: 64, pattern: 'id', desc: 'Upload ticket returned by storage.asset.presign' }
        ],
        returns: ['id', 'sha256', 'size', 'url'],
        returns_schema: ASSET_UPLOAD,
        description: 'Verify uploaded object bytes (size + sha256) against a presigned ticket and create the CAS asset record',
        ai: false,
        public: false
    },
    {
        name: 'storage.asset.external',
        params: [
            { name: 'url', type: 'string', required: true, maxLength: 2048, desc: 'http(s) URL served by the owning service' },
            { name: 'filename', type: 'string', maxLength: 128, desc: 'Original filename' },
            { name: 'mimeType', type: 'string', maxLength: 64, desc: 'MIME type' },
            { name: 'size', type: 'number', desc: 'Declared byte size — NOT verified by storage' },
            { name: 'visibility', type: 'string', maxLength: 16, desc: 'public | internal | private (default: internal)' }
        ],
        returns: ['id', 'kind', 'externalUrl', 'size', 'url'],
        returns_schema: ASSET_EXTERNAL,
        description: 'Register a placeholder for a file this storage does NOT hold, so it still gets an assetId. '
            + 'For large files the box serves itself (upload caps at ~3.7MB base64 through the Router). '
            + 'Storage stores only the pointer: no bytes, no sha256/dedup, no thumbnails, `size` is unverified, '
            + 'and once the URL is handed out storage is off the byte path — access control on the payload is '
            + 'the owning service\'s job. The pointer can dangle if that service deletes its copy.',
        ai: true,
        public: false   // writes need an authenticated owner, same as upload
    },
    {
        name: 'storage.asset.get',
        params: [
            { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id', desc: 'Asset ID' }
        ],
        returns: ['id', 'sha256'],
        returns_schema: ASSET_META,
        description: 'Get asset metadata',
        ai: true,
        // narrowed: anon RPC no longer reaches this. Public assets are served by the standalone
        // /file/:id route (own visibility gate), so RPC get needs no anonymous surface.
        public: false
    },
    {
        name: 'storage.asset.resolve',
        params: [
            { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id', desc: 'Asset ID' },
            { name: 'size', type: 'string', maxLength: 8, desc: 'Thumbnail size (sm|md|lg); omit for the original' }
        ],
        returns: ['url'],
        returns_schema: [
            { name: 'url', type: 'string', required: true }
        ],
        description: 'Resolve asset ID (optionally a thumbnail size) to an accessible object-store URL (unsigned for public assets in public mode; time-bounded signed URL for internal/private assets or private mode)',
        ai: false,
        // narrowed: anon RPC no longer reaches this. The anonymous public path is /file/:id
        // (302 → CDN for visibility:public); RPC resolve is a session-only convenience.
        public: false
    },
    {
        name: 'storage.asset.delete',
        params: [
            { name: 'id', type: 'string', required: true, maxLength: 64, pattern: 'id', desc: 'Asset ID to delete' }
        ],
        returns: ['deleted'],
        returns_schema: [
            { name: 'deleted', type: 'string', required: true }   // the deleted id string
        ],
        description: 'Delete an asset by ID (removes metadata from Redis and file from disk)',
        ai: false
    },
    {
        name: 'storage.asset.reap',
        params: [
            { name: 'limit', type: 'number', desc: 'Max expired assets to purge in one sweep (default 100, max 1000)' }
        ],
        returns: ['scanned', 'reaped', 'ids'],
        returns_schema: [
            { name: 'scanned', type: 'number', required: true },
            { name: 'reaped',  type: 'number', required: true },
            { name: 'ids',     type: 'array',  required: true }
        ],
        description: 'Sweep and purge expired TTL assets (admin or system.* bot)',
        ai: false,
        public: false
    },
    {
        name: 'storage.asset.list',
        // limit/offset is the fleet standard (autocheck/static/param-conventions.js is the
        // authoritative table); page/pageSize is the dialect this method shipped with and still
        // accepts, so existing callers keep working. logic/asset.js folds both through
        // library/pagination.js. `keyword` was accepted by the handler but never declared —
        // undeclared params are invisible to introspection, so no caller could discover the search.
        params: [
            { name: 'limit',    type: 'number', desc: 'Page size (fleet-standard)' },
            { name: 'offset',   type: 'number', desc: 'Rows to skip (fleet-standard)' },
            { name: 'page',     type: 'number', desc: 'DEPRECATED legacy dialect — use offset' },
            { name: 'pageSize', type: 'number', desc: 'DEPRECATED legacy dialect — use limit' },
            { name: 'keyword',  type: 'string', maxLength: 256, desc: 'Search id / originalName / sha256' }
        ],
        returns: ['items', 'total'],
        returns_schema: [
            { name: 'items', type: 'array',  required: true },
            { name: 'total', type: 'number', required: true }
        ],
        description: 'List all assets with pagination (prefer limit/offset) — optional keyword search',
        ai: false
    },
    {
        name: 'storage.asset.multi',
        params: [
            { name: 'ids', type: 'array', required: true, desc: 'Array of Asset IDs' }
        ],
        returns: ['items'],
        returns_schema: [
            { name: 'items', type: 'array', required: true }   // [{ id, url } | { id, url:null, error }]
        ],
        description: 'Batch resolve asset IDs to URLs',
        ai: false,
        public: false   // narrowed (spec-passport-self-issuance.md §7): requires a session, not anonymous
    },
    {
        name: 'storage.thumbnail.rebuild',
        params: [
            { name: 'force', type: 'boolean', desc: 'Overwrite existing thumbnails (default: false)' },
            { name: 'id', type: 'string', maxLength: 64, pattern: 'id', desc: 'Rebuild only this asset ID (omit for all)' }
        ],
        returns: ['processed', 'skipped', 'failed', 'total', 'errors'],
        returns_schema: [
            { name: 'processed', type: 'number', required: true },
            { name: 'skipped',   type: 'number', required: true },
            { name: 'failed',    type: 'number', required: true },
            { name: 'total',     type: 'number', required: true },
            { name: 'errors',    type: 'array',  required: true }   // [{ id, size, error }]
        ],
        description: 'Rebuild thumbnails for a single image asset (when `id` is provided) or all image assets',
        ai: false,
        public: false
    },
    {
        name: 'ping',
        params: [],
        returns: ['status', 'version', 'uptime'],
        description: 'Check service health',
        ai: false
    },
    {
        name: 'methods',
        params: [],
        description: 'Provide available method definitions',
        ai: false
    },
    {
        // The handler returns the entity-name MAP directly ({ asset: {...} }) — there is
        // NO top-level `entities` key. The legacy `returns: ['entities']` was a declaration
        // lie (checkReturn would flag a missing 'entities' key); removed. Matches how the
        // collection service declares `entities` (no `returns`). entities is exempt from
        // returns_schema per the contract convention.
        name: 'entities',
        params: [],
        description: 'Get entity definitions',
        ai: false
    }
];
