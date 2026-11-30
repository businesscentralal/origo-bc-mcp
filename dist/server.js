import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { preserveToolSchemaContract } from "./schemaCompat.js";
import { withStdioAuth } from "./auth/context.js";
import { registerDiscoveryTools } from "./tools/discovery.js";
import { registerWhoAmI } from "./tools/whoami.js";
import { registerTableMetadataTools } from "./tools/tableMetadata.js";
import { registerDataRecordTools } from "./tools/dataRecords.js";
import { registerSearchTools } from "./tools/search.js";
import { registerTotalsTools } from "./tools/totals.js";
import { registerMessageTypeTools } from "./tools/messageTypes.js";
import { registerQueueTools } from "./tools/queue.js";
import { registerAgingTools } from "./tools/aging.js";
import { registerPeriodBreakdownTools } from "./tools/periodBreakdown.js";
import { registerTranslationTools } from "./tools/translations.js";
import { registerIntegrationTimestampTools } from "./tools/integrationTimestamps.js";
import { registerMemoryConfigTools } from "./tools/memoryConfig.js";
import { registerIncomingDocumentTools } from "./tools/incomingDocuments.js";
import { registerCryptoTools } from "./tools/crypto.js";
import { registerBifrostSkillTools } from "./tools/bifrostSkill.js";
import { registerBcEventSubscriptionTools } from "./tools/bcEventSubscriptions.js";
import { registerApiEndpointTools } from "./tools/apiEndpoints.js";
import { registerDevServicesTools } from "./tools/devServices.js";
import { registerCosmoTools } from "./tools/cosmo.js";
import { registerSessionBootstrap } from "./tools/sessionBootstrap.js";
import { registerMessageTypesLite } from "./tools/messageTypes.js";
/**
 * Patch registerTool so every tool callback re-binds stdio auth via withStdioAuth.
 * Critical for Cursor AddMcpServer: handlers can run outside ALS and/or in a
 * duplicate auth/context module instance; withStdioAuth → ensureAuthBound uses
 * globalThis + local.settings rebuild. Cosmo tools stay fine when BC auth is
 * absent (ensureAuthBound is a no-op then).
 */
function patchRegisterToolWithStdioAuth(server) {
    const original = server.registerTool.bind(server);
    server.registerTool = ((name, config, cb) => {
        // SDK overloads: always last arg is the callback.
        return original(name, config, withStdioAuth(cb));
    });
}
/**
 * Builds a fresh MCP server instance with all tools registered.
 * One instance is created per Streamable HTTP session.
 */
export function buildServer() {
    const server = new McpServer({
        name: "origo-bc-mcp",
        version: "0.2.0",
    });
    patchRegisterToolWithStdioAuth(server);
    registerWhoAmI(server);
    registerDiscoveryTools(server);
    registerTableMetadataTools(server);
    registerDataRecordTools(server);
    registerSearchTools(server);
    registerTotalsTools(server);
    registerMessageTypeTools(server);
    registerQueueTools(server);
    registerAgingTools(server);
    registerPeriodBreakdownTools(server);
    registerTranslationTools(server);
    registerIntegrationTimestampTools(server);
    registerMemoryConfigTools(server);
    registerIncomingDocumentTools(server);
    registerCryptoTools(server);
    registerBifrostSkillTools(server);
    registerBcEventSubscriptionTools(server);
    registerApiEndpointTools(server);
    registerDevServicesTools(server);
    registerCosmoTools(server);
    registerSessionBootstrap(server);
    preserveToolSchemaContract(server);
    return server;
}
/**
 * Builds a lite MCP server with reduced tool count (25 tools, including the deprecated skill alias) for local LLMs.
 * Relies on invoke_message_type as the universal tool for most BC operations.
 */
export function buildLiteServer() {
    const server = new McpServer({
        name: "origo-bc-mcp",
        version: "0.2.0",
    });
    patchRegisterToolWithStdioAuth(server);
    registerWhoAmI(server); // 1 tool
    registerMessageTypesLite(server); // 3 tools: invoke_message_type, list_message_types, get_message_type_help
    registerDataRecordTools(server); // 5 tools: get_records, set_records, get_record_ids, batch_records, get_document_lines
    registerAgingTools(server); // 2 tools
    registerPeriodBreakdownTools(server); // 1 tool
    registerCryptoTools(server); // 3 tools
    registerBifrostSkillTools(server); // 1 tool + deprecated alias
    registerMemoryConfigTools(server); // 6 tools (user + company memory)
    registerSessionBootstrap(server); // 0 tools (prompts only)
    preserveToolSchemaContract(server);
    return server;
}
//# sourceMappingURL=server.js.map