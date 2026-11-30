/**
 * Company and user memory tools backed by Bifröst Foundation.
 */
import { z } from "zod";
import { resolveTarget, bcTask, fetchAllPages, json } from "../bc/runtime.js";
import { MCP_SOURCE } from "../bc/constants.js";
const MEMORY_LIST_BATCH_SIZE = 500;
const MEMORY_LIST_MAX_TAKE = 5000;
const MEMORY_GET_BATCH_SIZE = 100;
const MEMORY_GET_MAX_TAKE = 500;
// ── Registration ────────────────────────────────────────────────────────────
function registerMemoryTool(server, name, title, description, messageType, mode, scope) {
    if (mode === "set") {
        server.registerTool(name, {
            title,
            description,
            inputSchema: {
                id: z.string().optional().describe("Memory entry ID."),
                description: z.string().optional().describe("Short description."),
                memory: z.string().optional().describe("Memory content."),
                lcid: z.number().int().optional(),
                companyId: z.string().optional(),
            },
        }, async ({ id, description: desc, memory, lcid, companyId }) => {
            if (!desc && !memory && !id)
                throw new Error("At least one of 'id', 'description', or 'memory' is required.");
            const record = {};
            if (id)
                record.id = String(id);
            if (desc != null)
                record.description = String(desc);
            if (memory != null)
                record.memory = String(memory);
            const t = await resolveTarget({ companyId });
            const result = await bcTask(t.tenantId, t.environment, t.companyId, {
                specversion: "1.0", type: messageType, source: MCP_SOURCE,
                data: JSON.stringify({ data: [record] }),
                ...(lcid != null ? { lcid } : {}),
            });
            return json({ company: t.companyName, ...result });
        });
        return;
    }
    // list or get
    const maxTake = mode === "list" ? MEMORY_LIST_MAX_TAKE : MEMORY_GET_MAX_TAKE;
    const defaultTake = mode === "list" ? 50 : 10;
    const batchSize = mode === "list" ? MEMORY_LIST_BATCH_SIZE : MEMORY_GET_BATCH_SIZE;
    server.registerTool(name, {
        title,
        description,
        inputSchema: {
            tableView: z.string().optional().describe("Optional filter."),
            fetchAll: z.boolean().optional().describe("Auto-paginate."),
            skip: z.number().int().optional(),
            take: z.number().int().optional(),
            lcid: z.number().int().optional(),
            companyId: z.string().optional(),
        },
    }, async ({ tableView, fetchAll = false, skip = 0, take, lcid, companyId }) => {
        const capTake = Math.min(Number(take) || defaultTake, maxTake);
        const capSkip = Math.max(Number(skip) || 0, 0);
        const baseData = {};
        if (tableView)
            baseData.tableView = String(tableView);
        const t = await resolveTarget({ companyId });
        if (fetchAll) {
            const paged = await fetchAllPages(t.tenantId, t.environment, t.companyId, messageType, baseData, { lcid: lcid ?? undefined }, batchSize);
            return json({ company: t.companyName, skip: 0, take: paged.fetched, fetchAll: true, ...paged });
        }
        const result = await bcTask(t.tenantId, t.environment, t.companyId, {
            specversion: "1.0", type: messageType, source: MCP_SOURCE,
            data: JSON.stringify({ ...baseData, skip: capSkip, take: capTake }),
            ...(lcid != null ? { lcid } : {}),
        });
        return json({ company: t.companyName, skip: capSkip, take: capTake, ...result });
    });
}
export function registerMemoryConfigTools(server) {
    // Company memory
    registerMemoryTool(server, "list_company_memory", "List company memory", "Lists company-scoped memory entries.", "Memory.Company.List", "list", "company");
    registerMemoryTool(server, "get_company_memory", "Get company memory", "Gets company-scoped memory entry content.", "Memory.Company.Get", "get", "company");
    registerMemoryTool(server, "set_company_memory", "Set company memory", "Creates or updates a company-scoped memory entry.", "Memory.Company.Set", "set", "company");
    // User memory
    registerMemoryTool(server, "list_user_memory", "List user memory", "Lists user-scoped memory entries.", "Memory.User.List", "list", "user");
    registerMemoryTool(server, "get_user_memory", "Get user memory", "Gets user-scoped memory entry content.", "Memory.User.Get", "get", "user");
    registerMemoryTool(server, "set_user_memory", "Set user memory", "Creates or updates a user-scoped memory entry.", "Memory.User.Set", "set", "user");
}
//# sourceMappingURL=memoryConfig.js.map