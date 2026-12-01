const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const createEntity = require('../../../library/entity');
const clock = require('../../../library/clock');
const jsonrpc = require('../handlers/jsonrpc');
const { buildMethodIndex, lintProfile } = require('./lint');
const { generateProfile } = require('./generate');
const { createLogger } = require('../../../library/logger');

const logger = createLogger('fulfillment:profile');

// Canonical (stable key order) serialization → digest of the EXECUTABLE definition only
// (transitions + meta_fields — what gets reviewed and run). Binds an approval to the exact
// version: change one character and the digest changes (tamper-evident "who approved which").
function canonical(v) {
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
}
function execDigest(profile) {
    return crypto.createHash('sha256').update(canonical({
        transitions: profile.transitions || [],
        meta_fields: profile.meta_fields || [],
        ...(profile.stateTtls ? { stateTtls: profile.stateTtls } : {}),
        ...(profile.stateGuards ? { stateGuards: profile.stateGuards } : {}),
        ...(profile.concurrency ? { concurrency: profile.concurrency } : {}),
        ...(profile.assistPolicy ? { assistPolicy: profile.assistPolicy } : {}),
    })).digest('hex');
}

// Governance review axis (separate from the Entity Factory's ACTIVE/DELETED soft-delete
// `status`). A profile is USABLE iff it has no reviewState (trusted direct profile.create)
// OR reviewState === APPROVED. Submitted profiles sit in PENDING_REVIEW until an approver
// (≠ submitter) activates them — mirrors the orchestrator workflow C1 lane.
const REVIEW = { PENDING: 'PENDING_REVIEW', APPROVED: 'APPROVED', REJECTED: 'REJECTED' };

// Governance fields are server-controlled and must never be injected by callers on create/update/submit.
const GOVERNANCE_FIELDS = new Set([
    'reviewState', 'approvals', 'approvedDigest', 'submittedBy', 'submittedAt',
    'reReviewOf', 'rejectedBy', 'rejectedAt', 'rejectReason', 'enrolledBy', 'enrolledAt',
    'contributors', 'status', 'createdAt', 'updatedAt',
]);
function stripGovernance(params = {}) {
    const clean = {};
    for (const [k, v] of Object.entries(params || {})) {
        if (!GOVERNANCE_FIELDS.has(k)) clean[k] = v;
    }
    return clean;
}

/**
 * Build the lint method index from co-located service introspection. SOLO is single-repo /
 * single-machine (CLAUDE.md §单机部署), so the introspection arrays are local static data —
 * no runtime cross-service RPC, no permit. Best-effort: an unloadable service is skipped; an
 * empty index just makes generation surface method-existence errors instead of silently passing.
 * (In a future multi-process bundle these paths shift — fall back to system.capability.list then.)
 */
function localMethodIndex() {
    const apiRoot = path.join(__dirname, '..', '..', '..');   // api/
    const arrs = [];
    for (const tier of ['core', 'apps']) {
        const dir = path.join(apiRoot, tier);
        let svcs = [];
        try { svcs = fs.readdirSync(dir); } catch { continue; }
        for (const svc of svcs) {
            const f = path.join(dir, svc, 'handlers', 'introspection.js');
            try { if (fs.existsSync(f)) arrs.push(require(f)); } catch { /* skip unloadable */ }
        }
    }
    return buildMethodIndex(arrs);
}

/**
 * Profile Logic
 * @why Fulfillment profiles are state machine configurations stored in Redis.
 *      Uses the shared Entity Factory for consistent CRUD and soft delete behaviour.
 *      `generate` adds the NL → profile path: an LLM (via relay → agent.chat) proposes a
 *      profile, lint.js gates it, errors are fed back for a bounded repair loop, and a
 *      validated CANDIDATE is returned for human review — it does NOT auto-create.
 */
module.exports = (redis, config, relay) => {
    /**
     * Read the Router's `_tasks` egress whitelist for lint rule 7 (read-only, best-effort).
     *
     * @why Rule 4 proves an action's method EXISTS; it says nothing about whether the state
     *      machine may REACH it. The Router drops a `_task` to a non-whitelisted target
     *      **after** the transition already returned 200 — the caller sees a clean success
     *      and an intact history, and the only trace is a console.warn on the server. The
     *      default whitelist has exactly two entries (notification, gateway), so any profile
     *      that drives a real business action hits this on its FIRST run.
     * @attention Returning null turns rule 7 OFF rather than failing the lint: an unreadable
     *      key must never block authoring. But a MISSING key is logged — a silent-off gate is
     *      exactly the failure mode this rule exists to prevent.
     */
    async function routerTaskWhitelist() {
        // A partial config (unit tests construct this logic with just serviceName/idLengths)
        // simply has no key to read — rule 7 stays off, quietly. That is different from
        // "the key is declared but absent from Redis", which IS worth a warning below.
        const key = config && config.redis && config.redis.routerTaskWhitelistKey;
        if (!key) return null;
        try {
            const raw = await redis.get(key);
            if (!raw) {
                logger.warn(`Router task whitelist ${key} is absent — profile lint rule 7 (task egress) is OFF for this check. If the Router renamed the key, update config.redis.routerTaskWhitelistKey.`);
                return null;
            }
            const wl = JSON.parse(raw);
            return wl && typeof wl === 'object' ? wl : null;
        } catch (e) {
            logger.warn(`Could not read the Router task whitelist (${key}): ${e.message} — profile lint rule 7 (task egress) is OFF for this check.`);
            return null;
        }
    }

    /** Assemble lintProfile options: the optional action policy + the egress whitelist. */
    async function lintOptions(allowedActions = null) {
        const wl = await routerTaskWhitelist();
        return {
            ...(allowedActions ? { allowedActions } : {}),
            ...(wl ? { taskWhitelist: wl } : {})
        };
    }

    const factory = createEntity(redis, {
        serviceName: config.serviceName,
        entityName:  'profile',
        idLength:    config.idLengths.profile || 8,
        softDelete:  true,
        clientId:    true   // profiles use a meaningful caller-supplied key (e.g. 'standard_trade')
    });

    return {
        create:  (params) => factory.create(stripGovernance(params)),
        get:     (params) => factory.get(params),
        list:    (params) => factory.list(params),

        // update: trusted direct-create profiles (no reviewState) are unrestricted. For a
        // submission-lane profile, EXECUTABLE fields (transitions / meta_fields) are frozen
        // once submitted — editing them re-opens review: re-lint (reject if broken), reset to
        // PENDING_REVIEW, clear the prior approval. So a usable (APPROVED) profile is ALWAYS
        // exactly what was approved; the edited version must be re-approved (and its instances
        // freeze meanwhile via the instance activation gate). Metadata-only edits pass through.
        update: async (params = {}, req) => {
            if (!params.id) throw jsonrpc.MISSING_PARAM('id');
            const clean = stripGovernance(params);
            const existing = await factory.get({ id: clean.id });
            if (!existing.reviewState) return factory.update(clean);
            const execChanged =
                ('transitions'  in clean && canonical(clean.transitions)  !== canonical(existing.transitions))  ||
                ('meta_fields'  in clean && canonical(clean.meta_fields)  !== canonical(existing.meta_fields))  ||
                ('stateTtls'    in clean && canonical(clean.stateTtls)    !== canonical(existing.stateTtls))    ||
                ('stateGuards'  in clean && canonical(clean.stateGuards)  !== canonical(existing.stateGuards))  ||
                ('concurrency'  in clean && canonical(clean.concurrency)  !== canonical(existing.concurrency))  ||
                ('assistPolicy' in clean && canonical(clean.assistPolicy) !== canonical(existing.assistPolicy));
            if (!execChanged) return factory.update(clean);   // metadata-only edit — no re-review
            const lintReport = lintProfile({ ...existing, ...clean }, localMethodIndex(), await lintOptions());
            if (lintReport.errors.length) {
                throw jsonrpc.INVALID_PARAM(`Profile edit failed lint (executable fields are re-checked on edit): ${lintReport.errors.join('; ')}`);
            }
            const nextContributors = Array.from(new Set([
                ...(Array.isArray(existing.contributors) ? existing.contributors : []),
                ...(existing.submittedBy ? [existing.submittedBy] : []),
                ...(req && req.user ? [req.user] : []),
            ]));
            return factory.update({
                ...clean,
                reviewState: REVIEW.PENDING,
                approvals: [],
                approvedDigest: null,
                reReviewOf: existing.approvedDigest || null,
                submittedBy: (req && req.user) || existing.submittedBy || null,
                submittedAt: clock.now(),
                contributors: nextContributors,
            });
        },

        delete:  (params) => factory.delete(params),
        restore: (params) => factory.restore(params),
        destroy: (params) => factory.destroy(params),

        // NL requirement → lint-clean profile CANDIDATE (review-then-create; never auto-creates).
        generate: async (params = {}) => {
            const { requirement, profileId = null, maxRepairs } = params || {};
            if (!relay) throw jsonrpc.INTERNAL_ERROR('fulfillment.profile.generate requires a relay client (LLM bridge)');
            const callLLM = async (prompt) => {
                const r = await relay.call('agent.chat', { text: prompt });
                return (r && (r.text || r.content)) || '';
            };
            return generateProfile({
                requirement, profileId, callLLM, methodIndex: localMethodIndex(),
                ...(Number.isInteger(maxRepairs) ? { maxRepairs } : {}),
            });
        },

        // ── 投稿面 (submission lane) ───────────────────────────────────────────────
        // submit: untrusted/external authoring → lint-gated PENDING_REVIEW. It CREATES a new
        // profile in the review lane (it is not "submit an existing profile for review" —
        // that is `enroll` below). Only lint-clean profiles enter the review queue (the human
        // reviewer never sees structurally-broken ones); a submitted profile is NOT usable
        // until approved. `allowedActions` (optional) enforces the action policy (rule 6).
        //
        // submit { id, enroll: true } (admin-gated at the handler): move an EXISTING trusted
        // direct-create profile into the review lane (retroactive governance). Without this
        // path governance is a create-time-only opt-in — "run first, add review later", the
        // most common evolution, would be impossible (docs/feedback/
        // fulfillment-profile-submit-contract-and-enroll-gap.md §三.3). Enrolling re-lints the
        // stored definition and flips it to PENDING_REVIEW — its instances freeze immediately
        // via the activation gate (instance.js) until (re-)approved.
        submit: async (params = {}, req) => {
            const { allowedActions = null, enroll = false, ...rawProfile } = params || {};
            const profile = stripGovernance(rawProfile);

            if (enroll) {
                if (!profile.id) throw jsonrpc.MISSING_PARAM('id');
                const existing = await factory.get({ id: profile.id });
                if (existing.reviewState) {
                    throw jsonrpc.FORBIDDEN(`profile "${profile.id}" is already in the review lane (reviewState: ${existing.reviewState})`);
                }
                const lintReport = lintProfile(existing, localMethodIndex(), await lintOptions(allowedActions));
                if (lintReport.errors.length) {
                    // Refused at the gate (reviewer never sees broken ones); the profile STAYS
                    // trusted direct-create and remains usable — nothing changed.
                    return { ok: false, id: existing.id, reviewState: null, lintReport };
                }
                // enrolledBy, NOT submittedBy: enroll is a governance request, not content
                // authoring (the definition already existed). Recording it as submittedBy would
                // trip approve's "approver ≠ submitter" gate and deadlock single-admin systems.
                const updated = await factory.update({
                    id: existing.id,
                    reviewState: REVIEW.PENDING,
                    approvals: [],
                    approvedDigest: null,
                    enrolledBy: req?.user || null,
                    enrolledAt: clock.now(),
                });
                return { ok: true, id: updated.id, reviewState: REVIEW.PENDING, lintReport };
            }

            if (!profile.name && !profile.id) throw jsonrpc.MISSING_PARAM('name');
            if (!profile.id) {
                profile.id = String(profile.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32) || `p_${clock.now()}`;
            }
            const lintReport = lintProfile(profile, localMethodIndex(), await lintOptions(allowedActions));
            if (lintReport.errors.length) {
                return { ok: false, id: profile.id, reviewState: null, lintReport };   // rejected at the gate; nothing stored
            }
            let created;
            try {
                created = await factory.create({
                    ...profile,
                    reviewState: REVIEW.PENDING,
                    submittedBy: req?.user || null,
                    contributors: req?.user ? [req.user] : [],
                    approvals: [],
                    submittedAt: clock.now(),
                });
            } catch (e) {
                // The Entity Factory's generic "already exists" points callers the wrong way
                // here (they go debug a duplicated create instead of realizing submit IS a
                // create) — translate it into the submit-lane contract at the point of impact.
                if (/already exists/.test(e?.message || '')) {
                    const existing = await factory.get({ id: profile.id }).catch(() => null);
                    const lane = existing && existing.reviewState
                        ? `reviewState: ${existing.reviewState}`
                        : 'trusted direct-create — usable without review';
                    throw jsonrpc.INVALID_PARAM(
                        `profile.submit CREATES a new profile in the review lane; id "${profile.id}" already exists (${lane}). ` +
                        `Pick a different id — or, to move the existing profile into review, use submit { id: "${profile.id}", enroll: true } (admin).`
                    );
                }
                throw e;
            }
            return { ok: true, id: created.id, reviewState: REVIEW.PENDING, lintReport };
        },

        // approve: PENDING_REVIEW → APPROVED. Approver must differ from the submitter
        // (separation of duties); admin-gated at the handler. Now the profile is usable.
        approve: async ({ id } = {}, req) => {
            if (!id) throw jsonrpc.MISSING_PARAM('id');
            const profile = await factory.get({ id });
            if (profile.reviewState !== REVIEW.PENDING) throw jsonrpc.FORBIDDEN(`Cannot approve a profile in reviewState: ${profile.reviewState || '(none)'}`);
            const caller = req?.user || null;
            const contributors = Array.isArray(profile.contributors) ? profile.contributors : [];
            if (caller && ((profile.submittedBy && caller === profile.submittedBy) || contributors.includes(caller))) {
                throw jsonrpc.FORBIDDEN('Approver cannot be the same as the submitter');
            }
            // Bind the approval to the exact executable definition (tamper-evident). A later
            // executable edit resets reviewState (see update) → this digest no longer applies.
            const digest = execDigest(profile);
            return factory.update({
                id,
                reviewState: REVIEW.APPROVED,
                approvedDigest: digest,
                approvals: [...(profile.approvals || []), { approvedBy: caller, approvedAt: clock.now(), digest }],
            });
        },

        // reject: PENDING_REVIEW → REJECTED (stays unusable; restore re-submits via update).
        reject: async ({ id, reason = null } = {}, req) => {
            if (!id) throw jsonrpc.MISSING_PARAM('id');
            const profile = await factory.get({ id });
            if (profile.reviewState !== REVIEW.PENDING) throw jsonrpc.FORBIDDEN(`Cannot reject a profile in reviewState: ${profile.reviewState || '(none)'}`);
            return factory.update({ id, reviewState: REVIEW.REJECTED, rejectReason: reason, rejectedBy: req?.user || null, rejectedAt: clock.now() });
        },
    };
};
module.exports.execDigest = execDigest;
