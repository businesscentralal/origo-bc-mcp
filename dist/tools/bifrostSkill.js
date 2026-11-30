/**
 * Bifröst API skill tool — get_bifrost_api_skill.
 * Loads the API reference from the connected Bifröst Foundation tenant.
 */
import { z } from "zod";
import { bcTask, resolveTarget, json } from "../bc/runtime.js";
import { normalizeImplementationHelp } from "../bc/implementationHelp.js";
import { MCP_SOURCE } from "../bc/constants.js";
const CACHE_TTL_MS = 5 * 60 * 1000;
let cached = null;
async function fetchSkill(lcid, companyId) {
    const target = await resolveTarget({ companyId });
    const key = JSON.stringify([target.tenantId, target.environment, target.companyId, lcid]);
    if (cached?.key === key && Date.now() - cached.timestamp < CACHE_TTL_MS)
        return cached.text;
    const response = await bcTask(target.tenantId, target.environment, target.companyId, {
        specversion: "1.0",
        type: "Help.Implementation.Get",
        source: MCP_SOURCE,
        subject: "Help.Bifrost.Get",
        data: JSON.stringify({ detail: "full" }),
        lcid,
    });
    const help = normalizeImplementationHelp(response, "Help.Bifrost.Get");
    const notes = help.chapters?.notes;
    const text = typeof notes === "string" ? notes : help.markdown;
    if (!text?.trim())
        throw new Error("Bifröst Foundation returned no API reference. Update Bifrost Foundation and retry Help.Implementation.Get for Help.Bifrost.Get.");
    cached = { key, text, timestamp: Date.now() };
    return text;
}
function extractToc(md) {
    const lines = md.split("\n");
    return lines
        .filter((l) => /^#{1,4}\s/.test(l))
        .map((l) => {
        const m = l.match(/^(#{1,4})\s+(.*)/);
        if (!m)
            return l;
        const depth = m[1].length - 1;
        return "  ".repeat(depth) + "- " + m[2].trim();
    })
        .join("\n");
}
function extractSection(md, heading) {
    const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(`^(#{1,4})\\s+${escaped}\\s*$`, "im");
    const match = rx.exec(md);
    if (!match || match.index == null)
        return null;
    const startLevel = match[1].length;
    const afterHeading = md.slice(match.index + match[0].length);
    const endRx = new RegExp(`^#{1,${startLevel}}\\s`, "m");
    const endMatch = endRx.exec(afterHeading);
    const content = endMatch && endMatch.index != null ? afterHeading.slice(0, endMatch.index) : afterHeading;
    return (match[0] + content).trim();
}
export function registerBifrostSkillTools(server) {
    // Keep the previous public tool name for one release so configured clients can migrate.
    for (const name of ["get_bifrost_api_skill", "get_cloud_events_api_skill"]) {
        const deprecated = name !== "get_bifrost_api_skill";
        server.registerTool(name, {
            title: deprecated ? "Bifröst API skill (deprecated alias)" : "Bifröst API skill",
            description: (deprecated ? "Deprecated: use get_bifrost_api_skill. This alias will be removed in the next minor release. " : "") +
                "Loads the Bifröst API reference from the connected Foundation tenant. " +
                "Modes: 'toc' returns table of contents (default), 'section' returns a specific section by heading, 'full' returns the entire document.",
            inputSchema: {
                mode: z.enum(["toc", "section", "full"]).optional().describe("Retrieval mode (default 'toc')."),
                heading: z.string().optional().describe("Section heading to retrieve (required when mode='section')."),
                lcid: z.number().int().optional().describe("Language ID (default 1033)."),
                companyId: z.string().optional(),
            },
        }, async ({ mode = "toc", heading, lcid = 1033, companyId }) => {
            if (mode === "section" && !heading)
                throw new Error("Parameter 'heading' is required when mode='section'.");
            const md = await fetchSkill(lcid, companyId);
            if (mode === "full") {
                return json({ mode: "full", length: md.length, content: md });
            }
            if (mode === "section") {
                if (!heading)
                    throw new Error("Parameter 'heading' is required when mode='section'.");
                const section = extractSection(md, heading);
                if (!section) {
                    const toc = extractToc(md);
                    return json({ mode: "section", heading, found: false, hint: "Section not found. Available headings:", toc });
                }
                return json({ mode: "section", heading, found: true, content: section });
            }
            // toc (default)
            return json({ mode: "toc", toc: extractToc(md) });
        });
    }
}
//# sourceMappingURL=bifrostSkill.js.map