require('dotenv').config();
const pkg = require('./package.json');
const { intFromEnv } = require('../../library/env');
const { portFor, urlFor } = require('../../library/ports');

module.exports = {
    port: portFor('fulfillment', 8050),
    debug: process.env.DEBUG === 'true',
    serviceName: process.env.SERVICE_NAME || 'fulfillment',
    version: pkg.version,
    redisUrl: process.env.REDIS_URL || 'redis://localhost:6699',
    routerUrl: process.env.ROUTER_URL || urlFor('router', 8600),
    routerPublicKey: process.env.ROUTER_PUBLIC_KEY || '8HrBBG5X9BSKWFaX8QW7hoektDyRZFePb2R9Ad5D84ji',

    // Optional background reaper sweep interval (ms). 0 = disabled (external schedule / RPC calls reap).
    reapIntervalMs: intFromEnv('FULFILLMENT_REAP_INTERVAL_MS', 0),
    // Background delayed-action due-zset tick interval (ms). 0 = disabled (manual/scheduled flush).
    delayTickMs: intFromEnv('FULFILLMENT_DELAY_TICK_MS', 2000),
    // Optional system-wide default prefix for newly created fulfillment instance IDs (e.g. 'ERP' -> 'FL-ERP-YYYYMMDD-NNNN').
    defaultIdPrefix: process.env.FULFILLMENT_ID_PREFIX || 'FL',

    idLengths: {
        profile: 8
    },

    redis: {
        instancePrefix:      'FULFILLMENT:INSTANCE:',
        instanceIndex:       'FULFILLMENT:INSTANCE:INDEX',
        indexPrefix:         'FULFILLMENT:IDX:',
        sourceIndexPrefix:   'FULFILLMENT:SOURCE:',
        callbackTokenPrefix: 'FULFILLMENT:CBTOKEN:',
        delayedQueueZset:    'FULFILLMENT:DELAYED',
        barrierPrefix:       'FULFILLMENT:BARRIER:', // RESERVED: used by logic/barrier.js
        barrierIndex:        'FULFILLMENT:BARRIER:INDEX', // RESERVED: used by logic/barrier.js
        activeKeyPrefix:     'FULFILLMENT:ACTIVEKEY:', // RESERVED: used by logic/lanes.js
        lanePrefix:          'FULFILLMENT:LANE:', // RESERVED: used by logic/lanes.js
        profilePrefix:       'FULFILLMENT:PROFILE:',
        profileIndex:        'FULFILLMENT:PROFILE:INDEX',

        // READ-ONLY mirror of the Router's own key (router/config.js `redis.taskWhitelistKey`,
        // seeded at Router boot, edited via the admin RPC setting.task.update). The profile
        // linter reads it to answer "can this profile's actions actually leave the state
        // machine" — see logic/lint.js rule 7. Named for what it is (`router*`) so nobody
        // mistakes it for a key this service owns; fulfillment never writes it.
        // @attention If the Router ever renames its key, this read returns null and rule 7
        //   silently turns OFF (it is opt-in). That is the same failure class the rule
        //   exists to catch, so profile.js logs a warning when the key is missing rather
        //   than failing quiet.
        routerTaskWhitelistKey:  'SYSTEM:CONFIG:TASK_WHITELIST',
        routerActiveServicesKey: 'active_services', // RESERVED: read-only mirror for logic/profile.js bundle method discovery
        routerCapabilityKey:     'system:capability:list' // RESERVED: read-only mirror for logic/profile.js bundle method discovery
    },

    description: {
        en: {
            main: [
                'Fulfillment Lifecycle Engine',
                'Manages order fulfillment state transitions, business rules, and ERP task orchestration'
            ],
            methods: {
                'fulfillment.instance.create':     ['Create a new fulfillment instance for an order'],
                'fulfillment.instance.get':        ['Get fulfillment instance details and history'],
                'fulfillment.instance.list':       ['List fulfillment instances with optional secondary-index filters and lightweight projection'],
                'fulfillment.instance.reindex':    ['Rebuild secondary ZSET indexes for existing fulfillment instances (admin/system)'],
                'fulfillment.instance.transition': ['Trigger a state transition on a fulfillment instance'],
                'fulfillment.instance.cancel':     ['Cancel a fulfillment instance (fires cancel_requested)'],
                'fulfillment.instance.hold':       ['Pause a fulfillment instance (fires hold_requested)'],
                'fulfillment.instance.suspend':    ['Suspend a fulfillment instance into ASSIST_REQUIRED from any state with a structured checkpoint'],
                'fulfillment.instance.resume':     ['Resume a held or suspended fulfillment instance back to its blocked/previous state'],
                'fulfillment.instance.reap':       ['Sweep and transition instances whose current state exceeded profile.stateTtls'],
                'fulfillment.instance.flush':      ['Dispatch due declarative delayed transition actions (delayMs / notBefore)'],
                'fulfillment.instance.token.issue': ['Issue a single-use capability callback token scoped to an instance and allowedEvents'],
                'fulfillment.instance.callback':   ['Consume a single-use capability callback token to advance a fulfillment instance'],
                'fulfillment.instance.override':   ['Admin force-advance, skipping the JsonLogic condition'],
                'fulfillment.instance.update':     ['Update instance metadata (merges meta; caches meta_fields.source values)'],
                'fulfillment.profile.generate':    ['Generate a fulfillment profile candidate from a natural-language requirement (LLM + lint + repair); returns a reviewed candidate, does not create it'],
                'fulfillment.profile.submit':      ['Submit a NEW profile into the review lane (CREATES it; lint-gated → PENDING_REVIEW; not usable until approved). With { id, enroll: true } (admin): move an existing trusted profile into review instead'],
                'fulfillment.profile.approve':     ['Approve a PENDING_REVIEW profile → APPROVED (admin; approver ≠ submitter)'],
                'fulfillment.profile.reject':      ['Reject a PENDING_REVIEW profile → REJECTED (admin)'],
                'fulfillment.profile.create':      ['Create a fulfillment profile (state machine configuration)'],
                'fulfillment.profile.get':         ['Get a fulfillment profile'],
                'fulfillment.profile.list':        ['List all fulfillment profiles'],
                'fulfillment.profile.update':      ['Update a fulfillment profile'],
                'fulfillment.profile.delete':      ['Soft delete a fulfillment profile'],
                'fulfillment.profile.restore':     ['Restore a soft-deleted profile'],
                'fulfillment.profile.destroy':     ['Permanently delete a fulfillment profile'],
                'fulfillment.barrier.create':      ['Register a fan-in batch barrier for N child tasks'],
                'fulfillment.barrier.checkin':     ['Atomically check in a child task outcome to a batch barrier'],
                'fulfillment.barrier.get':         ['Inspect progress and child outcomes of a batch barrier'],
                'fulfillment.barrier.reap':        ['Sweep expired PENDING batch barriers and fire onSettled once'],
                'ping':    ['Service health check'],
                'methods': ['Get service method list'],
                'entities': ['Get entity schema definitions']
            }
        },
        zh: {
            main: [
                '履约生命周期引擎',
                '管理订单履约状态流转、业务规则校验及 ERP 任务编排'
            ],
            methods: {
                'fulfillment.instance.create':     ['创建新的履约实例'],
                'fulfillment.instance.get':        ['获取履约实例详情及历史'],
                'fulfillment.instance.list':       ['列出履约实例（支持二级索引过滤、仅查活跃单与轻量投影）'],
                'fulfillment.instance.reindex':    ['幂等重建履约实例二级索引（管理员/系统任务）'],
                'fulfillment.instance.transition': ['触发履约实例状态流转'],
                'fulfillment.instance.cancel':     ['取消履约实例（触发 cancel_requested）'],
                'fulfillment.instance.hold':       ['暂停履约实例（触发 hold_requested）'],
                'fulfillment.instance.suspend':    ['从任意活跃状态将履约实例挂入 ASSIST_REQUIRED 人工协助栈并保存断点上下文'],
                'fulfillment.instance.resume':     ['恢复已暂停或人工协助挂起的履约实例至原阻塞状态'],
                'fulfillment.instance.reap':       ['扫描并推进超过 profile.stateTtls 驻留时限的僵尸履约实例'],
                'fulfillment.instance.flush':      ['扫描并触发已到期的声明式延迟动作（delayMs / notBefore）'],
                'fulfillment.instance.token.issue': ['签发绑定单实例与允许事件集的一次性回调凭证（Capability Token）'],
                'fulfillment.instance.callback':   ['凭一次性回调凭证推进履约实例（原子单次消费 + 防重放）'],
                'fulfillment.instance.override':   ['管理员强制推进（跳过 JsonLogic 条件）'],
                'fulfillment.instance.update':     ['更新履约实例元数据（合并 meta；缓存 meta_fields.source 值）'],
                'fulfillment.profile.generate':    ['用自然语言需求生成履约配置模板候选（LLM + 校验 + 修复）；返回经校验的候选，不直接创建'],
                'fulfillment.profile.submit':      ['投稿一个新配置模板进入审核通道（是创建，不是提交已有模板；lint 把关 → PENDING_REVIEW）；审批前不可用。带 { id, enroll: true }（管理员）则把既有可信模板转入审核'],
                'fulfillment.profile.approve':     ['审批通过 PENDING_REVIEW 模板 → APPROVED（管理员；审批人 ≠ 投稿人）'],
                'fulfillment.profile.reject':      ['驳回 PENDING_REVIEW 模板 → REJECTED（管理员）'],
                'fulfillment.profile.create':      ['创建履约配置模板（状态机配置）'],
                'fulfillment.profile.get':         ['获取履约配置模板'],
                'fulfillment.profile.list':        ['列出所有履约配置模板'],
                'fulfillment.profile.update':      ['更新履约配置模板'],
                'fulfillment.profile.delete':      ['软删除履约配置模板'],
                'fulfillment.profile.restore':     ['恢复已软删除的配置模板'],
                'fulfillment.profile.destroy':     ['永久删除履约配置模板'],
                'fulfillment.barrier.create':      ['注册扇入批次汇聚屏障（等待 N 张子单终态）'],
                'fulfillment.barrier.checkin':     ['向批次汇聚屏障原子打卡子任务终态结果'],
                'fulfillment.barrier.get':         ['查询批次汇聚屏障进度与子任务结果'],
                'fulfillment.barrier.reap':        ['扫描并收口超时的 PENDING 批次汇聚屏障'],
                'ping':    ['服务健康检查'],
                'methods': ['获取服务方法列表'],
                'entities': ['获取实体定义']
            }
        }
    },

    seeds: {
        categories: []
    }
};
