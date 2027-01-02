module.exports = {
    emits: [
        {
            stream:      'EVENT:WORKFLOW:RESULT',
            type:        'workflow.run.completed',
            trigger:     'workflow.run 完成（所有 step 执行成功）',
            description: '工作流完整执行成功后发出，携带完整 trace',
            mechanism:   'redis.xAdd 直写（runner.js）',
            payload: {
                workflow_id: 'string',
                status:      "'completed'",
            },
        },
        {
            stream:      'EVENT:WORKFLOW:STATUS',
            type:        'workflow.run.failed',
            trigger:     'workflow.run step 执行失败',
            description: '任一非 ignore_error step 抛错后发出，携带失败 step id、错误信息及可选 Saga 补偿结果',
            mechanism:   'redis.xAdd 直写（runner.js）',
            payload: {
                workflow_id:         'string',
                status:              "'failed'",
                failed_step:         'string',
                error:               'string',
                compensation_failed: 'boolean? — 仅当配置了 Saga 补偿时携带',
                compensation:        'array? — Saga 补偿各步执行结果',
            },
        },
        {
            stream:      'EVENT:WORKFLOW:DEAD_LETTER',
            type:        'workflow.compensation.failed',
            trigger:     'Saga 补偿步骤自身执行失败',
            description: '正向步骤失败后触发的逆序 Saga 补偿步骤失败，需人工介入对账清理',
            mechanism:   'redis.xAdd 直写（runner.js）',
            payload: {
                workflow_id:  'string',
                failed_step:  'string',
                compensation: 'array — 补偿步骤结果与失败明细',
            },
        },
        {
            stream:      'EVENT:WORKFLOW:NEEDS_GRANT',
            type:        'workflow.needs_grant',
            trigger:     '异步 workflow 执行触发 H6 footprint 预审失败（service bot permit 不足）',
            description: '运行时权限不足时发出，通知管理员调 orchestrator.run.grant 一次性补授权后继续',
            mechanism:   'relay → event.emit（system.orchestrator bot，worker.js）',
            payload: {
                runId:          'string|null',
                workflowId:     'string',
                missingMethods: 'string[]',
                triggerSource:  'string',
                pausedAt:       'number',
            },
        },
    ],
    subscribes: [
        {
            stream:      '由各 workflow 模板的 event_subscriptions 字段动态决定',
            type:        '*',
            consumer:    'orchestrator matcher（consumer group "orchestrator"，xReadGroup 循环）',
            description: 'Matcher 消费所有订阅的 EVENT:* 流（若仅有 PENDING_REVIEW 订阅者则暂存至 ORCHESTRATOR:EVENTQ:PARKED），匹配 ACTIVE workflow 后入队执行。',
        },
    ],
};
