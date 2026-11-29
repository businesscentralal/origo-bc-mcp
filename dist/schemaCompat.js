/**
 * Zod 4 emits a different JSON Schema than Zod 3 for the same tool input definitions
 * (AB#369). To keep the published tool input contract unchanged we restore the Zod 3
 * semantics in the tools/list response:
 *  - object schemas with declared properties publish `additionalProperties: false`;
 *  - `.int()` no longer adds safe-integer minimum/maximum bounds;
 *  - `z.record(z.string(), …)` no longer adds `propertyNames: {type: "string"}`.
 * Explicit bounds (anything other than the implicit safe-integer range) are kept.
 */
const SAFE_MAX = Number.MAX_SAFE_INTEGER;
export function restoreZod3SchemaShape(node) {
    if (Array.isArray(node))
        return node.map(restoreZod3SchemaShape);
    if (node === null || typeof node !== "object")
        return node;
    const src = node;
    const out = {};
    for (const [key, value] of Object.entries(src)) {
        if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
            // property names are data, not keywords: only recurse into each property schema
            out[key] = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restoreZod3SchemaShape(v)]));
        }
        else {
            out[key] = restoreZod3SchemaShape(value);
        }
    }
    if (src.type === "integer") {
        if (out.minimum === -SAFE_MAX)
            delete out.minimum;
        if (out.maximum === SAFE_MAX)
            delete out.maximum;
    }
    if (src.type === "object") {
        const pn = out.propertyNames;
        if (pn && Object.keys(pn).length === 1 && pn.type === "string")
            delete out.propertyNames;
        if (out.properties && Object.keys(out.properties).length > 0 && out.additionalProperties === undefined)
            out.additionalProperties = false;
    }
    return out;
}
/** Wraps the SDK tools/list handler so the published input schemas keep their Zod 3 shape. */
export function preserveToolSchemaContract(server) {
    const handlers = server.server._requestHandlers;
    const original = handlers.get("tools/list");
    if (!original)
        return;
    handlers.set("tools/list", async (req, extra) => {
        const result = await original(req, extra);
        for (const tool of result.tools ?? []) {
            if (tool.inputSchema)
                tool.inputSchema = restoreZod3SchemaShape(tool.inputSchema);
        }
        return result;
    });
}
//# sourceMappingURL=schemaCompat.js.map