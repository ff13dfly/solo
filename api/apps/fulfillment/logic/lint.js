/**
 * Fulfillment profile linter — proves a profile's state-machine conditions and v1.8
 * convergence policies are statically valid against the cross-service introspection index.
 *
 * Pure, never throws. Sub-validators live in `./lint-rules` (Rules 1–11, 15) and
 * `./lint-policies` (Rules 9b, 12, 13, 14).
 */

const {
    ID_PREFIX_RE,
    READ_ONLY_SOURCE_SUFFIXES,
    FORBIDDEN_SOURCE_SERVICES,
    normalizeIdPrefix,
    isSafeMetaSourceMethod,
    buildMethodIndex,
    metaVarsInCondition,
    collectConditionMetaKeys,
    lintSourcedMetaFields,
    lintStateGuardsAndMeta,
    lintTransitionConditionsAndActions,
    lintGraphEgressTtlsAndEvidence,
} = require('./lint-rules');
const {
    lintTransitionPrepare,
    lintConcurrencyAndAssist,
    lintStateCaseDrift,
} = require('./lint-policies');
const { validateIndexMetaFields } = require('./instance-index');

/**
 * Lint one fulfillment profile against a method index.
 * Returns { errors: string[], warnings: string[] }. Never throws.
 */
function lintProfile(profile, methodIndex = {}, options = {}) {
    const errors = [];
    const warnings = [];
    const checkMethodExistence = !(options && options.checkMethodExistence === false);
    const pname = (profile && (profile.name || profile.id)) ? (profile.id || profile.name) : '(profile)';

    if (profile && profile.meta_fields !== undefined && !Array.isArray(profile.meta_fields)) {
        errors.push(`${pname}: meta_fields must be an array`);
    }
    if (profile && profile.transitions !== undefined && !Array.isArray(profile.transitions)) {
        errors.push(`${pname}: transitions must be an array`);
    }
    if (profile && profile.idPrefix !== undefined && profile.idPrefix !== null) {
        if (!normalizeIdPrefix(profile.idPrefix)) {
            errors.push(`${pname}: idPrefix '${String(profile.idPrefix)}' is invalid — must be 'FL', a 2-6 char uppercase alphanumeric code (e.g. 'INV'), or 'FL-<CODE>'`);
        }
    }
    if (profile && profile.indexMetaFields !== undefined && profile.indexMetaFields !== null) {
        errors.push(...validateIndexMetaFields(profile.indexMetaFields, pname));
    }

    const metaFields = Array.isArray(profile && profile.meta_fields) ? profile.meta_fields : [];
    const fieldKeys = new Set(metaFields.map((f) => f && f.key).filter(Boolean));
    const transitions = Array.isArray(profile && profile.transitions) ? profile.transitions : [];

    // 1 + 2 — sourced meta_fields
    lintSourcedMetaFields({ pname, metaFields, fieldKeys, methodIndex, checkMethodExistence, errors, warnings });

    // Known states in the transition graph (plus built-in initial/terminal states)
    const graphStates = new Set(['DRAFT', 'COMPLETED', 'CANCELLED']);
    for (const t of transitions) {
        if (t && typeof t.from === 'string' && t.from && t.from !== '*') graphStates.add(t.from);
        if (t && typeof t.to === 'string' && t.to) graphStates.add(t.to);
    }

    // 10 — profile.stateGuards & state_meta
    const { stateGuards, customTerminals, nonRepeatableStates } = lintStateGuardsAndMeta({
        pname, profile, graphStates, errors, warnings,
    });

    // 3, 4, 11, 15 — transition conditions & actions
    lintTransitionConditionsAndActions({
        pname, transitions, metaFields, fieldKeys, methodIndex, checkMethodExistence, customTerminals, errors, warnings,
    });

    // 5, 6, 7, 8, 9a — graph reachability, allowedActions, taskWhitelist, stateTtls, evidence
    const { reachable, allowSet, stateTtls } = lintGraphEgressTtlsAndEvidence({
        pname, profile, transitions, fieldKeys, options, errors, warnings,
    });

    // 12 — transition.prepare & transientKeys
    lintTransitionPrepare({
        pname, profile, transitions, methodIndex, checkMethodExistence, allowSet, stateTtls, customTerminals, reachable, errors,
    });

    // 13 & 14 — concurrency / lane & assistPolicy
    lintConcurrencyAndAssist({
        pname, profile, transitions, graphStates, customTerminals, nonRepeatableStates, reachable, errors,
    });

    // 9b — state case-drift guard
    lintStateCaseDrift({
        pname, transitions, stateTtls, stateGuards, errors, warnings,
    });

    return { errors, warnings };
}

module.exports = {
    lintProfile,
    buildMethodIndex,
    metaVarsInCondition,
    collectConditionMetaKeys,
    isSafeMetaSourceMethod,
    normalizeIdPrefix,
    ID_PREFIX_RE,
    READ_ONLY_SOURCE_SUFFIXES,
    FORBIDDEN_SOURCE_SERVICES,
};
