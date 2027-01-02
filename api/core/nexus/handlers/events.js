module.exports = {
    emits: [
        {
            stream:      '由 Sentinel context.emit.stream 声明固定',
            type:        '由 Sentinel context.emit.type 声明固定',
            trigger:     'Sentinel 反应循环满足 emit_when 条件（可选经 autorun agent.decide 后触发）',
            description: 'Sentinel 在反应结束时按 NEXUS:EMIT:{ref}:{sentinelId} SETNX at-most-once 回抛至多一条新事件，stream 与 type 在建档时静态锁死（inverted gate）。',
            mechanism:   'relay → event.emit（system.nexus bot）',
            payload:     '动态 — 由 Sentinel context.emit.payload_template 插值生成',
        },
        {
            stream:      '由 scheduler emit_event action.stream 配置决定',
            type:        '动态 — 由 Schedule.action.type 字段决定',
            trigger:     'nexus.schedule 到期触发（action.kind === "emit_event"）',
            description: '定时任务（Schedule）的 emit_event 动作：到期后向指定 stream 发出指定 type 的事件（注：schedule 还支持 run_command 与 call_method 动作）。',
            mechanism:   'relay → event.emit（system.nexus bot）',
            payload:     '动态 — 由 Schedule.action.payload 配置决定',
        },
    ],
    subscribes: [
        {
            stream:      '由各 Sentinel 的 eventSubscriptions 动态注册（外加默认 EVENT:WORKFLOW:STATUS / RESULT）',
            type:        '*',
            consumer:    'nexus stream consumer（consumer group "nexus"，xReadGroup 循环）',
            description: 'Nexus 消费所有活跃 Sentinel 订阅的 stream。具体 stream 列表在运行时由订阅表动态同步。',
        },
    ],
};
