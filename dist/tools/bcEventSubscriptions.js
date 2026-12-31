/**
 * BC External Business Event Subscription tools.
 * Uses the BC Runtime REST API (not Bifröst tasks).
 */
import { z } from "zod";
import { bcApiRequest, resolveTarget, json } from "../bc/runtime.js";
const RUNTIME_API = { publisher: "microsoft", group: "runtime", version: "v1.0" };
const DEFINITIONS = "externalbusinesseventdefinitions";
const SUBSCRIPTIONS = "externaleventsubscriptions";
// ── HTTP helpers ────────────────────────────────────────────────────────────
/** Calls BC in the cloud and on-prem alike; the connection decides the address and the sign-in. */
async function bcApiCall(t, path, method, body, route = RUNTIME_API) {
    const res = await bcApiRequest(t.tenantId, t.environment, method, path, { ...route, body });
    if (res.status >= 400) {
        const text = typeof res.body === "string" ? res.body : JSON.stringify(res.body);
        throw new Error(`BC API HTTP ${res.status}: ${String(text).slice(0, 400)}`);
    }
    return (res.body ?? {});
}
/** The shared secret is never shown whole. */
const maskState = (v) => (v ? `${String(v).slice(0, 4)}****` : null);
// ── Registration ────────────────────────────────────────────────────────────
export function registerBcEventSubscriptionTools(server) {
    server.registerTool("list_bc_business_event_definitions", {
        title: "List BC business event definitions",
        description: "Lists all [ExternalBusinessEvent] definitions registered on the BC environment. " +
            "Use this to discover event names and appIds before creating a subscription.",
        inputSchema: {
            filter: z.string().optional().describe("Text filter (matches name, displayName, description, category, appName)."),
            companyId: z.string().optional(),
        },
    }, async ({ filter, companyId }) => {
        const t = await resolveTarget({ companyId });
        const data = await bcApiCall(t, DEFINITIONS, "GET");
        let items = (data.value ?? []);
        if (filter) {
            const f = String(filter).toLowerCase();
            items = items.filter((d) => ["name", "displayName", "description", "category", "appName"].some((k) => String(d[k] || "").toLowerCase().includes(f)));
        }
        return json({
            environment: t.environment,
            count: items.length,
            definitions: items.map((d) => ({
                name: d.name, displayName: d.displayName, description: d.description,
                category: d.category, eventVersion: d.eventVersion, appId: d.appId, appName: d.appName,
                appVersion: d.appVersion, appPublisher: d.appPublisher, payload: d.payload,
            })),
        });
    });
    server.registerTool("list_bc_business_event_subscriptions", {
        title: "List BC event subscriptions",
        description: "Lists all active External Business Event subscriptions on the BC environment.",
        inputSchema: {
            companyId: z.string().optional(),
        },
    }, async ({ companyId }) => {
        const t = await resolveTarget({ companyId });
        const data = await bcApiCall(t, SUBSCRIPTIONS, "GET");
        const items = (data.value ?? []);
        return json({
            environment: t.environment,
            tenantId: t.tenantId,
            count: items.length,
            subscriptions: items.map((s) => ({
                id: s.id || s.subscriptionId,
                companyId: s.companyId,
                companyName: s.companyName,
                eventName: s.eventName,
                appId: s.appId,
                notificationUrl: s.notificationUrl,
                subscriptionState: s.subscriptionState,
                clientStateMask: maskState(s.clientState),
            })),
        });
    });
    server.registerTool("create_bc_business_event_subscription", {
        title: "Create BC event subscription",
        description: "Registers a new External Business Event subscription. " +
            "BC will POST notifications to the notificationUrl when the event fires.",
        inputSchema: {
            notificationUrl: z.string().describe("Webhook URL that receives event notifications."),
            eventName: z.string().describe("Event name from list_bc_business_event_definitions."),
            appId: z.string().describe("GUID of the BC extension that defines the event."),
            clientState: z.string().optional().describe("Shared secret echoed back on notifications."),
            eventVersion: z.string().optional().describe("Event version."),
            companyId: z.string().optional(),
        },
    }, async ({ notificationUrl, eventName, appId, clientState, eventVersion, companyId }) => {
        const t = await resolveTarget({ companyId });
        // The subscription belongs to one company. BC needs its Name, not the display name (which can be longer than 30 characters).
        const list = await bcApiCall(t, "companies", "GET", undefined, {});
        const company = (list.value ?? []).find((c) => c.id.toLowerCase() === t.companyId.toLowerCase());
        if (!company)
            throw new Error(`Company ${t.companyId} not found. Use bc_list_companies to see available companies.`);
        const body = {
            companyName: company.name,
            companyId: company.id,
            eventName: String(eventName),
            appId: String(appId),
            notificationUrl: String(notificationUrl),
        };
        if (eventVersion)
            body.eventVersion = String(eventVersion);
        const effectiveClientState = clientState ?? process.env.BC_EVENTS_CLIENT_STATE;
        if (effectiveClientState)
            body.clientState = effectiveClientState;
        const result = await bcApiCall(t, SUBSCRIPTIONS, "POST", body);
        return json({
            company: company.displayName || company.name, environment: t.environment,
            eventName, appId, notificationUrl, eventVersion: eventVersion ?? null,
            result: { ...result, ...("clientState" in result ? { clientState: maskState(result.clientState) } : {}) },
        });
    });
    server.registerTool("renew_bc_business_event_subscription", {
        title: "Renew BC event subscription",
        description: "Updates (PATCH) an existing External Business Event subscription.",
        inputSchema: {
            subscriptionId: z.string().describe("Subscription ID to update."),
            notificationUrl: z.string().describe("New webhook URL."),
            companyId: z.string().optional(),
        },
    }, async ({ subscriptionId, notificationUrl, companyId }) => {
        const t = await resolveTarget({ companyId });
        const path = `${SUBSCRIPTIONS}(${subscriptionId})`;
        const result = await bcApiCall(t, path, "PATCH", { notificationUrl: String(notificationUrl) });
        return json({
            environment: t.environment,
            subscriptionId: (result.id || result.subscriptionId || subscriptionId),
            notificationUrl: (result.notificationUrl || notificationUrl),
            updated: true,
        });
    });
    server.registerTool("delete_bc_business_event_subscription", {
        title: "Delete BC event subscription",
        description: "Removes a BC External Business Event subscription. BC will stop sending notifications immediately.",
        inputSchema: {
            subscriptionId: z.string().describe("Subscription ID to delete."),
            companyId: z.string().optional(),
        },
    }, async ({ subscriptionId, companyId }) => {
        const t = await resolveTarget({ companyId });
        const path = `${SUBSCRIPTIONS}(${subscriptionId})`;
        await bcApiCall(t, path, "DELETE");
        return json({ environment: t.environment, subscriptionId, deleted: true });
    });
}
//# sourceMappingURL=bcEventSubscriptions.js.map