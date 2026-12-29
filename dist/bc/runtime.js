/**
 * Core BC runtime — sends Bifröst messages to BC and follows data URLs.
 * Ported from the legacy server's shared/bcRuntime.js.
 */
import { config } from "../config.js";
import { getAuthContext } from "../auth/context.js";
import { getSelection } from "../session/store.js";
import { assertTenantAccess } from "../auth/tenantAccess.js";
import { getBcAccessToken, listCompanies, onPremAuthHeader } from "./client.js";
import { MCP_SOURCE } from "./constants.js";
const BC_HOST = "api.businesscentral.dynamics.com";
const FETCH_ALL_BATCH_SIZE = 1000;
/** Hard cap on total records returned by fetchAllPages to prevent OOM on large tables. */
const FETCH_ALL_MAX_RECORDS = 10_000;
const CUSTOM_API_GROUP = "bifrost";
function dbg(...args) {
    if (config.debug)
        console.log("[BC]", ...args);
}
// ── Retry-capable fetch ─────────────────────────────────────────────────────
async function bcFetch(url, init, retries = 3) {
    let last = "";
    for (let attempt = 0; attempt <= retries; attempt++) {
        const res = await fetch(url, init);
        if (res.status === 429 || res.status === 503) {
            // 429 is load, 503 is often a tenant that Business Central cannot open: name the status and the answer.
            const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
            last = `HTTP ${res.status}${body ? `: ${body}` : ""}`;
            const retryAfter = Number(res.headers.get("Retry-After") || 2);
            await new Promise((r) => setTimeout(r, retryAfter * 1000));
            continue;
        }
        return res;
    }
    throw new Error(`BC fetch failed after ${retries} retries (${last})`);
}
function buildCustomApiRoute(tenantId, environment, companyId, resource) {
    const ctx = getAuthContext();
    if (ctx.conn.onPrem) {
        const base = ctx.conn.baseUrl.replace(/\/$/, "");
        const tenant = ctx.conn.onPremTenant ?? "default";
        return {
            basePath: `${base}/api/origo/${CUSTOM_API_GROUP}/v1.0/companies(${companyId})/${resource}`,
            querySuffix: `?tenant=${encodeURIComponent(tenant)}`,
        };
    }
    return {
        basePath: `https://${BC_HOST}/v2.0/${tenantId}/${environment}/api/origo/${CUSTOM_API_GROUP}/v1.0/companies(${companyId})/${resource}`,
        querySuffix: "",
    };
}
async function bcFetchCustomApi(route, urlSuffix, init) {
    const url = `${route.basePath}${urlSuffix}${route.querySuffix}`;
    const res = await bcFetch(url, init);
    // A keyed queue action can return 404 for an expired or unknown queue ID.
    // Only collection POSTs indicate that the Foundation API is unavailable.
    if (res.status === 404 && init.method === "POST" && urlSuffix === "") {
        await res.text();
        throw new Error("Bifröst Foundation is not installed or its API is unavailable (HTTP 404). Install Bifrost Foundation from AppSource and check the company and tenant.");
    }
    return { res, route, url };
}
// ── Company resolution ──────────────────────────────────────────────────────
const companiesCache = new Map();
/**
 * Resolves the target tenantId, environment, and company for a tool call.
 * Per-call overrides take precedence over the session selection.
 */
export async function resolveTarget(overrides) {
    const ctx = getAuthContext();
    const sel = getSelection(ctx.sessionId);
    const tenantId = await assertTenantAccess(overrides?.tenantId ?? sel.tenantId);
    const environment = overrides?.environment ?? sel.environment ?? ctx.conn.environment ?? config.defaultEnvironment;
    if (!environment) {
        throw new Error("No environment selected. Call bc_select first or pass environment.");
    }
    // Resolve company
    const companyOverride = overrides?.companyId ?? sel.companyId;
    if (ctx.conn.onPrem) {
        const id = companyOverride ?? ctx.conn.companyId;
        if (!id)
            throw new Error("On-prem mode: set BC_COMPANY_ID or pass companyId.");
        return {
            tenantId,
            environment,
            companyId: id,
            companyName: ctx.conn.companyName ?? id,
        };
    }
    const cacheKey = `${tenantId}|${environment}`;
    let companies = companiesCache.get(cacheKey);
    if (!companies) {
        companies = await listCompanies(tenantId, environment);
        companiesCache.set(cacheKey, companies);
    }
    if (!companies.length)
        throw new Error("No companies found in Business Central.");
    if (companyOverride) {
        const needle = companyOverride.toLowerCase();
        const found = companies.find((c) => c.id.toLowerCase() === needle || c.name.toLowerCase() === needle || c.displayName.toLowerCase() === needle);
        if (!found)
            throw new Error(`Company '${companyOverride}' not found. Use bc_list_companies to see available companies.`);
        return { tenantId, environment, companyId: found.id, companyName: found.displayName };
    }
    // Fall back to connection's companyId, then env vars, then first company
    const connId = ctx.conn.companyId;
    const envId = process.env.BC_COMPANY_ID;
    const envName = (process.env.BC_COMPANY_NAME ?? "").toLowerCase();
    let company;
    if (connId) {
        company = companies.find((c) => c.id.toLowerCase() === connId.toLowerCase());
    }
    else if (envId) {
        company = companies.find((c) => c.id.toLowerCase() === envId.toLowerCase());
    }
    else if (envName) {
        company = companies.find((c) => c.name.toLowerCase() === envName);
    }
    if (!company)
        company = companies[0];
    return { tenantId, environment, companyId: company.id, companyName: company.displayName };
}
/** Structured error fields a Bifrost error response can carry (#138). */
const STRUCTURED_ERROR_KEYS = ["code", "parameter", "received", "expected", "nextStep", "errors", "warnings"];
/**
 * Builds the error raised for a BC `status: "Error"` response. A structured Bifrost error
 * (`code`, `parameter`, `errors[]`, ...) is passed through whole as JSON, so the caller sees every
 * field and every collected error; a plain one keeps its `error` text.
 */
export function bcResponseError(result) {
    const structured = STRUCTURED_ERROR_KEYS.some((k) => k in result);
    const errMsg = structured
        ? JSON.stringify(result)
        : Array.isArray(result.error)
            ? JSON.stringify(result.error)
            : String(result.error || JSON.stringify(result));
    const err = new Error(errMsg);
    if (Array.isArray(result.error))
        err.bcErrors = result.error;
    err.bcResponse = result;
    return err;
}
export async function bcTask(tenantId, environment, companyId, envelope) {
    const ctx = getAuthContext();
    let auth;
    let route;
    if (ctx.conn.onPrem) {
        auth = onPremAuthHeader(ctx.conn);
        route = buildCustomApiRoute(tenantId, environment, companyId, "tasks");
    }
    else {
        const token = await getBcAccessToken(tenantId);
        auth = `Bearer ${token}`;
        route = buildCustomApiRoute(tenantId, environment, companyId, "tasks");
    }
    dbg(`  type=${envelope.type} subject=${envelope.subject || ""}`);
    const { res, url: taskUrl } = await bcFetchCustomApi(route, "", {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify(envelope),
    });
    dbg(`POST ${taskUrl}`);
    const task = (await res.json());
    dbg(`  status=${task.status}${task.data ? " (has data URL)" : ""}`);
    if (task.status === "Error")
        throw bcResponseError(task);
    // If the task returns a data URL, follow it
    if (!task.data)
        return task;
    let dataStr = String(task.data);
    // BC may generate a malformed data URL when ?tenant= is in the task URL.
    // Pattern: .../responses?tenant=X(GUID)/data → .../responses(GUID)/data?tenant=X
    const malformedMatch = dataStr.match(/\/responses\?tenant=([^(]+)\(([0-9a-f-]+)\)\/data$/i);
    if (malformedMatch) {
        const [, tenant, guid] = malformedMatch;
        dataStr = dataStr.replace(`/responses?tenant=${tenant}(${guid})/data`, `/responses(${guid})/data?tenant=${tenant}`);
    }
    // On-prem BC builds the data URL from its own PublicODataBaseUrl (often http://localhost:7048), which differs
    // from the host the connection uses (e.g. host.docker.internal from inside a container). When the path is
    // under the connection's base path, rebase the URL onto the connection's origin so it can be followed.
    if (ctx.conn.onPrem && ctx.conn.baseUrl) {
        try {
            const d = new URL(dataStr);
            const b = new URL(ctx.conn.baseUrl);
            const basePath = b.pathname.replace(/\/+$/, "");
            if (d.origin !== b.origin && basePath && d.pathname.startsWith(basePath + "/")) {
                dataStr = b.origin + d.pathname + d.search;
            }
        }
        catch {
            /* leave dataStr unchanged */
        }
    }
    const isSaas = dataStr.startsWith(`https://${BC_HOST}/`);
    const isOnPrem = ctx.conn.onPrem &&
        (() => {
            try {
                return new URL(dataStr).hostname === new URL(ctx.conn.baseUrl).hostname;
            }
            catch {
                return false;
            }
        })();
    if (!isSaas && !isOnPrem)
        return task;
    const contentType = String(task.datacontenttype ?? "").toLowerCase();
    const isBinary = contentType.includes("pdf") || contentType.includes("octet-stream");
    const dataRes = await bcFetch(dataStr, {
        method: "GET",
        headers: { Authorization: auth },
    });
    if (isBinary) {
        const buf = Buffer.from(await dataRes.arrayBuffer());
        return { datacontenttype: task.datacontenttype, dataBase64: buf.toString("base64") };
    }
    const raw = await dataRes.text();
    const isText = contentType.includes("csv") || contentType.includes("plain") || contentType.includes("markdown");
    if (isText)
        return { result: raw };
    let result;
    try {
        result = JSON.parse(raw);
    }
    catch {
        return { result: raw };
    }
    if (result.status === "Error")
        throw bcResponseError(result);
    return result;
}
// ── bcQueuePost — POST to BC's /queues endpoint ─────────────────────────────
/**
 * Posts a Bifröst message to the BC /queues endpoint for async processing.
 * Returns the raw response (statusCode + parsed body).
 * Use this instead of bcTask for queue_message_type — BC has no Queue.Post
 * message type handler; the queue is a direct REST endpoint.
 */
export async function bcQueuePost(tenantId, environment, companyId, envelope) {
    const ctx = getAuthContext();
    let auth;
    let route;
    if (ctx.conn.onPrem) {
        auth = onPremAuthHeader(ctx.conn);
        route = buildCustomApiRoute(tenantId, environment, companyId, "queues");
    }
    else {
        const token = await getBcAccessToken(tenantId);
        auth = `Bearer ${token}`;
        route = buildCustomApiRoute(tenantId, environment, companyId, "queues");
    }
    dbg(`  type=${envelope.type} subject=${envelope.subject || ""}`);
    const { res, url: queueUrl } = await bcFetchCustomApi(route, "", {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify(envelope),
    });
    dbg(`POST ${queueUrl}`);
    const text = await res.text();
    if (!text.trim())
        return { statusCode: res.status };
    try {
        return { statusCode: res.status, ...JSON.parse(text) };
    }
    catch {
        return { statusCode: res.status, _raw: text };
    }
}
async function resolveQueueAuth(tenantId, environment, companyId) {
    const ctx = getAuthContext();
    if (ctx.conn.onPrem) {
        return {
            auth: onPremAuthHeader(ctx.conn),
            route: buildCustomApiRoute(tenantId, environment, companyId, "queues"),
        };
    }
    const token = await getBcAccessToken(tenantId);
    return {
        auth: `Bearer ${token}`,
        route: buildCustomApiRoute(tenantId, environment, companyId, "queues"),
    };
}
function mapQueueStatus(statusCode, raw, bcResponse) {
    if (statusCode === 201)
        return { status: "running", message: "Queue task is still running" };
    if (statusCode === 204)
        return { status: "deleted", message: "Queue entry deleted or not found" };
    if (statusCode === 200) {
        const resp = bcResponse;
        if (resp && resp.status === "Error") {
            return { status: "bc_error", message: String(resp.error ?? "BC returned an error") };
        }
        return { status: "bc_success", message: "Queue task completed successfully" };
    }
    if (statusCode >= 400) {
        if (raw.includes("status code '0'")) {
            return { status: "deleted", message: "Queue task was cancelled or never started (BC status 0)" };
        }
        return { status: "error", message: `BC queue status call failed (HTTP ${statusCode})` };
    }
    return { status: "unknown", message: `Unexpected queue status response (HTTP ${statusCode})` };
}
export async function bcQueueStatus(tenantId, environment, companyId, queueId) {
    const { auth, route } = await resolveQueueAuth(tenantId, environment, companyId);
    const { res, url: statusUrl } = await bcFetchCustomApi(route, `(${queueId})/Microsoft.NAV.GetStatus`, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({}),
    });
    dbg(`POST ${statusUrl}`);
    const raw = await res.text();
    let bcResponse;
    if (res.status === 200) {
        const locationUrl = res.headers.get("location") ?? res.headers.get("Location");
        if (locationUrl) {
            // Read the queue entity to get datacontenttype (the /data download reports octet-stream)
            const entityUrl = `${route.basePath}(${queueId})${route.querySuffix}`;
            const entityRes = await bcFetch(entityUrl, { method: "GET", headers: { Authorization: auth } });
            const entityRaw = await entityRes.text();
            let datacontenttype = "";
            try {
                datacontenttype = String(JSON.parse(entityRaw).datacontenttype ?? "").toLowerCase();
            }
            catch { /* ignore */ }
            const isBinary = datacontenttype.includes("pdf") || datacontenttype.includes("octet-stream");
            const isText = datacontenttype.includes("csv") || datacontenttype.includes("plain") || datacontenttype.includes("markdown");
            // Build data URL from location — on-prem needs special handling because
            // BC returns a broken public-alias URL; rebuild from the configured base.
            let dataUrl;
            const ctx2 = getAuthContext();
            if (ctx2.conn.onPrem) {
                const m = locationUrl.match(/\/responses\(([^)]+)\)/i);
                const responsesId = m ? m[1] : queueId;
                dataUrl = `${route.basePath.replace(/\/queues$/, "/responses")}(${responsesId})/data${route.querySuffix}`;
            }
            else {
                try {
                    const u = new URL(locationUrl);
                    const locPath = u.pathname + u.search;
                    dataUrl = `${u.protocol}//${u.host}${locPath.includes("?") ? locPath.replace("?", "/data?") : `${locPath}/data`}`;
                }
                catch {
                    dataUrl = locationUrl.includes("?") ? locationUrl.replace("?", "/data?") : `${locationUrl}/data`;
                }
            }
            const dataRes = await bcFetch(dataUrl, { method: "GET", headers: { Authorization: auth } });
            if (dataRes.ok) {
                if (isBinary) {
                    const buf = Buffer.from(await dataRes.arrayBuffer());
                    bcResponse = { datacontenttype: datacontenttype || "application/octet-stream", dataBase64: buf.toString("base64") };
                }
                else if (isText) {
                    bcResponse = await dataRes.text();
                }
                else {
                    const dataRaw = await dataRes.text();
                    try {
                        bcResponse = JSON.parse(dataRaw);
                    }
                    catch {
                        bcResponse = dataRaw;
                    }
                }
            }
        }
    }
    const mapped = mapQueueStatus(res.status, raw, bcResponse);
    return {
        statusCode: res.status,
        ...mapped,
        ...(bcResponse !== undefined ? { bcResponse } : {}),
    };
}
export async function bcQueueRetry(tenantId, environment, companyId, queueId) {
    const { auth, route } = await resolveQueueAuth(tenantId, environment, companyId);
    const { res, url: retryUrl } = await bcFetchCustomApi(route, `(${queueId})/Microsoft.NAV.RetryTask`, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({}),
    });
    dbg(`POST ${retryUrl}`);
    const raw = await res.text();
    const status = res.status === 200 ? "retried" : res.status === 204 ? "none" : "error";
    const message = res.status === 200 ? "Queue task retry initiated" :
        res.status === 204 ? "No task to retry or already running" :
            `BC queue retry failed (HTTP ${res.status})`;
    return { statusCode: res.status, status, message, ...(raw ? { _raw: raw } : {}) };
}
export async function bcQueueCancel(tenantId, environment, companyId, queueId) {
    const { auth, route } = await resolveQueueAuth(tenantId, environment, companyId);
    const { res, url: cancelUrl } = await bcFetchCustomApi(route, `(${queueId})/Microsoft.NAV.CancelTask`, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({}),
    });
    dbg(`POST ${cancelUrl}`);
    const raw = await res.text();
    const status = res.status === 200 ? "cancelled" : res.status === 204 ? "none" : "error";
    const message = res.status === 200 ? "Queue task cancelled" :
        res.status === 204 ? "No task to cancel or cancellation failed" :
            `BC queue cancel failed (HTTP ${res.status})`;
    return { statusCode: res.status, status, message, ...(raw ? { _raw: raw } : {}) };
}
// ── bcGet — simple GET ──────────────────────────────────────────────────────
export async function bcGet(tenantId, path) {
    const token = await getBcAccessToken(tenantId);
    const res = await bcFetch(`https://${BC_HOST}${path}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok)
        throw new Error(`BC API HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json());
}
function buildApiBaseUrl(tenantId, environment, opts) {
    const ctx = getAuthContext();
    if (opts?.publisher && opts?.group && opts?.version) {
        if (ctx.conn.onPrem) {
            const base = ctx.conn.baseUrl.replace(/\/$/, "");
            const tenant = ctx.conn.onPremTenant ?? "default";
            return {
                baseUrl: `${base}/api/${opts.publisher}/${opts.group}/${opts.version}`,
                querySuffix: `?tenant=${encodeURIComponent(tenant)}`,
            };
        }
        return {
            baseUrl: `https://${BC_HOST}/v2.0/${tenantId}/${environment}/api/${opts.publisher}/${opts.group}/${opts.version}`,
            querySuffix: "",
        };
    }
    // Standard API v2.0
    if (ctx.conn.onPrem) {
        const base = ctx.conn.baseUrl.replace(/\/$/, "");
        const tenant = ctx.conn.onPremTenant ?? "default";
        return {
            baseUrl: `${base}/api/v2.0`,
            querySuffix: `?tenant=${encodeURIComponent(tenant)}`,
        };
    }
    return {
        baseUrl: `https://${BC_HOST}/v2.0/${tenantId}/${environment}/api/v2.0`,
        querySuffix: "",
    };
}
export async function bcApiRequest(tenantId, environment, method, path, opts) {
    const ctx = getAuthContext();
    const { baseUrl, querySuffix } = buildApiBaseUrl(tenantId, environment, opts);
    let url = `${baseUrl}/${path}`;
    // Append OData query params for GET
    if (opts?.params && Object.keys(opts.params).length) {
        const qs = new URLSearchParams(opts.params).toString();
        url += querySuffix ? `${querySuffix}&${qs}` : `?${qs}`;
    }
    else if (querySuffix) {
        url += querySuffix;
    }
    const auth = ctx.conn.onPrem
        ? onPremAuthHeader(ctx.conn)
        : `Bearer ${await getBcAccessToken(tenantId)}`;
    const headers = {
        Authorization: auth,
        Accept: opts?.accept ?? "application/json",
    };
    if (method === "POST" || method === "PATCH") {
        headers["Content-Type"] = "application/json";
    }
    if ((method === "PATCH" || method === "DELETE") && opts?.etag !== undefined) {
        headers["If-Match"] = opts.etag;
    }
    else if (method === "PATCH" || method === "DELETE") {
        headers["If-Match"] = "*";
    }
    dbg(`${method} ${url}`);
    const start = Date.now();
    const res = await bcFetch(url, {
        method,
        headers,
        ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const durationMs = Date.now() - start;
    const respHeaders = {};
    for (const [k, v] of res.headers.entries())
        respHeaders[k] = v;
    const raw = await res.text();
    let body;
    try {
        body = JSON.parse(raw);
    }
    catch {
        body = raw || null;
    }
    return { status: res.status, headers: respHeaders, body, durationMs };
}
// ── fetchAllPages — paginate through all results ────────────────────────────
export async function fetchAllPages(tenantId, environment, companyId, messageType, dataPayload, extraEnvelope = {}, batchSize = FETCH_ALL_BATCH_SIZE, maxRecords = FETCH_ALL_MAX_RECORDS) {
    let skip = 0;
    const allRecords = [];
    let noOfRecords;
    do {
        const effectiveBatch = Math.min(batchSize, maxRecords - allRecords.length);
        const result = await bcTask(tenantId, environment, companyId, {
            specversion: "1.0",
            type: messageType,
            source: MCP_SOURCE,
            data: JSON.stringify({ ...dataPayload, skip, take: effectiveBatch }),
            ...extraEnvelope,
        });
        const page = (result.result ?? result.value ?? (Array.isArray(result) ? result : []));
        if (noOfRecords === undefined && result.noOfRecords !== undefined) {
            noOfRecords = Number(result.noOfRecords);
        }
        allRecords.push(...page);
        skip += page.length;
        if (!page.length)
            break;
        if (allRecords.length >= maxRecords)
            break;
    } while (noOfRecords === undefined || allRecords.length < noOfRecords);
    const total = noOfRecords ?? allRecords.length;
    const truncated = allRecords.length < total ? true : undefined;
    return { records: allRecords, noOfRecords: total, fetched: allRecords.length, truncated };
}
// ── Helpers ─────────────────────────────────────────────────────────────────
const TABLE_NAME_RE = /^[a-zA-Z0-9 _\-./&()#\[\]"']+$/;
export function validateTableName(table) {
    if (!table || typeof table !== "string")
        throw new Error("Table name is required.");
    if (!TABLE_NAME_RE.test(table)) {
        throw new Error(`Invalid table name: '${table}'. Only alphanumeric, spaces, and common punctuation allowed.`);
    }
}
export function toMarkdownTable(headers, rows) {
    if (!headers.length)
        return "";
    const hdr = `| ${headers.join(" | ")} |`;
    const sep = `| ${headers.map(() => "---").join(" | ")} |`;
    const body = rows
        .map((row) => `| ${row.map((c) => String(c ?? "")).join(" | ")} |`)
        .join("\n");
    return [hdr, sep, body].join("\n");
}
/** Extract result array from a bcTask response. */
export function extractRows(result) {
    if (Array.isArray(result.result))
        return result.result;
    if (Array.isArray(result.value))
        return result.value;
    if (Array.isArray(result))
        return result;
    return [];
}
/** Standard JSON response wrapper for MCP tools. */
export function json(data) {
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}
//# sourceMappingURL=runtime.js.map