const { STATUS } = require('../../../library/constants');

module.exports = {
    "agenda": {
        name: "agenda",
        description: "A time block in the calendar",
        fields: {
            "id": { type: "string", description: "Unique 8-char Base58 identifier", required: true },
            "title": { type: "string", description: "Agenda title", required: true },
            "date": { type: "string", description: "Event date (YYYY-MM-DD)", required: true },
            "content": { type: "string", description: "Details or notes (supports #todoId auto-linking)" },
            "startTime": { type: "string", description: "Start time (HH:mm)", required: true },
            "endTime": { type: "string", description: "End time (HH:mm)", required: true },
            "todoId": { type: "string", description: "Linked Todo ID (8-char Base58)" },
            "status": { type: "enum", options: [STATUS.ACTIVE, "SCHEDULED", "BUSY", "DONE", "CANCELLED"], description: "Agenda status (defaults to ACTIVE on create)" },
            "ext": { type: "object", description: "Extensible metadata" },
            "createdAt": { type: "datetime", description: "Creation timestamp (epoch ms)" },
            "updatedAt": { type: "datetime", description: "Last update timestamp (epoch ms)" }
        }
    },
    "todo": {
        name: "todo",
        description: "A long-term project or task tracked in Markdown",
        softDelete: true,
        fields: {
            "id": { type: "string", description: "Unique 8-char Base58 identifier", required: true },
            "name": { type: "string", description: "Todo name", required: true },
            "content": { type: "string", description: "Markdown content" },
            "status": { type: "enum", options: [STATUS.ACTIVE, "PENDING", "IN_PROGRESS", "COMPLETED", "ARCHIVED", STATUS.DELETED], description: "Todo status (defaults to ACTIVE on create; DELETED on soft delete)" },
            "priority": { type: "enum", options: ["LOW", "NORMAL", "HIGH", "URGENT"], description: "Task urgency level" },
            "tags": { type: "array", description: "List of tags" },
            "relatedAgendas": { type: "array", description: "List of related agenda IDs" },
            "ext": { type: "object", description: "Extensible metadata" },
            "createdAt": { type: "datetime", description: "Creation timestamp (epoch ms)" },
            "updatedAt": { type: "datetime", description: "Last update timestamp (epoch ms)" }
        }
    }
};
