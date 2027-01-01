/**
 * BC Developer Services MCP tools — metadata, symbols, publish .app / artifacts,
 * uninstall/unpublish via Automation API, AL unit tests (bc_dev_run_tests), and release
 * builds with a runtime package (bc_dev_build_runtime_package).
 *
 * Still out of scope: general alc compile orchestration, container CRUD
 * (use Cosmo Alpaca lifecycle tools instead).
 */
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { getAuthContext } from "../auth/context.js";
import { resolveTarget, json } from "../bc/runtime.js";
import { resolveDeveloperBaseUrl, bcDevRequest, findExtensions, automationBoundAction, automationAuthError, defaultSymbolsDir, defaultArtifactDir, downloadToFile, extractAppsFromZip, schemaUpdateModeQuery, tenantQuery, buildAppMultipart, readAppBytes, } from "../bc/developer.js";
import { resolveTestLanguage, runBcTests } from "../bc/runTests.js";
import { runContainerScript } from "../bc/containerScript.js";
import { automationInstaller, buildCleanAppDataScript, buildInstallScript, buildUninstallScript, installViaAutomation, isGuid, listAllExtensions, reinstallDependents, sshInstaller, } from "../bc/appLifecycle.js";
import { buildRuntimePackage } from "../bc/runtimePackage.js";
import { assignPremiumPlan } from "../bc/premiumPlan.js";
const schemaUpdateModeEnum = z
    .enum(["Synchronize", "Recreate", "ForceSync", "synchronize", "recreate", "forcesync"])
    .optional()
    .describe("SchemaUpdateMode for /dev/apps (default Synchronize).");
function normalizeSchemaMode(mode) {
    if (!mode)
        return "Synchronize";
    const lower = mode.toLowerCase();
    if (lower === "recreate")
        return "Recreate";
    if (lower === "forcesync")
        return "ForceSync";
    return "Synchronize";
}
const reinstallSchema = {
    reinstallDependents: z
        .boolean()
        .optional()
        .describe("List installed extensions before the publish (Automation API) and afterwards reinstall every app the " +
        "publish left uninstalled, in dependency order (retry passes). Returns a before/after summary."),
    reinstallVia: z
        .enum(["automation", "ssh"])
        .optional()
        .describe("How to reinstall: Automation API Microsoft.NAV.install (default) or Cosmo SSH Install-NAVApp (needs containerId)."),
    containerId: z.string().optional().describe("Cosmo container id — needed for reinstallVia=ssh."),
    companyId: z.string().optional().describe("Company for the Automation API extension list (default: session selection)."),
};
/**
 * Wraps a publish: snapshot installed extensions, publish, then reinstall what the publish
 * uninstalled. Without reinstallDependents it only publishes.
 */
async function publishWithReinstall(args, publish, publishedSomething) {
    if (!args.reinstallDependents)
        return publish();
    if (args.reinstallVia === "ssh" && !args.containerId?.trim()) {
        throw new Error("reinstallVia=ssh needs containerId.");
    }
    const t = await resolveTarget({ companyId: args.companyId });
    let before;
    try {
        before = await listAllExtensions(t);
    }
    catch (err) {
        throw new Error("reinstallDependents needs the Automation API extension list before publishing, and it failed " +
            `(nothing was published): ${err instanceof Error ? err.message : String(err)}`);
    }
    const result = await publish();
    if (!publishedSomething(result))
        return result;
    const installer = args.reinstallVia === "ssh"
        ? sshInstaller(args.containerId.trim(), { tenant: args.tenant })
        : automationInstaller(t);
    try {
        const reinstall = await reinstallDependents(before, () => listAllExtensions(t), installer);
        return { ...result, reinstall };
    }
    catch (err) {
        return { ...result, reinstall: { error: err instanceof Error ? err.message : String(err) } };
    }
}
const sshCommonSchema = {
    sshUser: z.string().optional().describe("SSH username (default sshuser / COSMO_SSH_USER)."),
    timeoutMs: z.number().int().positive().optional().describe("Remote script timeout (default 600000)."),
    sshWaitSeconds: z.number().optional().describe("How long to wait for SSH after enabling it (default 300)."),
    allowRestart: z.boolean().optional().describe("Let the SSH check Stop → Start the container as a last resort (default false)."),
};
async function publishAppFile(appPath, opts) {
    const ctx = getAuthContext();
    const { bytes, fileName } = readAppBytes(appPath);
    const tq = tenantQuery(ctx.conn, opts.tenant);
    const sq = schemaUpdateModeQuery(normalizeSchemaMode(opts.schemaUpdateMode));
    const qs = [tq, sq].filter(Boolean).join("&");
    const { body } = buildAppMultipart(fileName, bytes);
    const res = await bcDevRequest("POST", `/dev/apps${qs ? `?${qs}` : ""}`, {
        body,
    });
    return {
        fileName,
        bytes: bytes.length,
        statusCode: res.status,
        durationMs: res.durationMs,
        developerBaseUrl: resolveDeveloperBaseUrl(ctx.conn),
        body: res.body,
        ok: res.status >= 200 && res.status < 300,
        ...(res.status >= 400
            ? { error: typeof res.body === "string" ? res.body : res.body ?? res.rawText.slice(0, 500) }
            : {}),
    };
}
/**
 * Resolve artifact download URL from:
 * - plain HTTPS URL to .app or .zip
 * - Azure DevOps build artifact (downloadUrl or REST build artifacts API URL)
 * - GitHub Actions artifact download URL / release asset URL
 */
async function resolveArtifactDownload(input) {
    if (input.url) {
        const headers = {};
        // Optional tokens via env when caller didn't pass dedicated auth blocks
        if (process.env.ADO_PAT && /dev\.azure\.com|visualstudio\.com/i.test(input.url)) {
            headers.Authorization =
                "Basic " + Buffer.from(`:${process.env.ADO_PAT}`).toString("base64");
        }
        if (process.env.GITHUB_TOKEN && /github\.com|api\.github\.com/i.test(input.url)) {
            headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
            // Actions artifact /zip rejects application/octet-stream (HTTP 415).
            // Release asset API URLs need octet-stream; Actions artifacts need vnd.github+json.
            if (/\/actions\/artifacts\/\d+\/zip/i.test(input.url)) {
                headers.Accept = "application/vnd.github+json";
            }
            else if (/api\.github\.com/i.test(input.url)) {
                headers.Accept = "application/octet-stream";
            }
            else {
                headers.Accept = "*/*";
            }
        }
        const name = basename(new URL(input.url).pathname) || `artifact-${randomUUID()}`;
        return { downloadUrl: input.url, headers, suggestedName: name };
    }
    if (input.azureDevOps) {
        const { organization, project, buildId, artifactName, pat } = input.azureDevOps;
        const token = pat ?? process.env.ADO_PAT ?? process.env.AZURE_DEVOPS_EXT_PAT;
        if (!token) {
            throw new Error("Azure DevOps artifact download requires pat or ADO_PAT / AZURE_DEVOPS_EXT_PAT.");
        }
        const auth = "Basic " + Buffer.from(`:${token}`).toString("base64");
        const listUrl = `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(project)}` +
            `/_apis/build/builds/${encodeURIComponent(String(buildId))}/artifacts?api-version=7.1`;
        const listRes = await fetch(listUrl, { headers: { Authorization: auth } });
        if (!listRes.ok) {
            throw new Error(`ADO artifacts list failed HTTP ${listRes.status}: ${(await listRes.text()).slice(0, 300)}`);
        }
        const list = (await listRes.json());
        const art = (list.value ?? []).find((a) => a.name === artifactName);
        if (!art?.resource?.downloadUrl) {
            throw new Error(`Artifact '${artifactName}' not found on build ${buildId}. Available: ${(list.value ?? []).map((a) => a.name).join(", ")}`);
        }
        return {
            downloadUrl: art.resource.downloadUrl,
            headers: { Authorization: auth },
            suggestedName: `${artifactName}.zip`,
        };
    }
    if (input.github) {
        const { owner, repo, artifactId, releaseTag, assetName, token } = input.github;
        const ghToken = token ?? process.env.GITHUB_TOKEN;
        const headers = {
            "User-Agent": "origo-bc-mcp",
            Accept: "application/vnd.github+json",
        };
        if (ghToken)
            headers.Authorization = `Bearer ${ghToken}`;
        if (artifactId) {
            // Actions artifact archive — Accept must be vnd.github+json (octet-stream → HTTP 415).
            // fetch follows the redirect to the zip body.
            const downloadUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
                `/actions/artifacts/${encodeURIComponent(String(artifactId))}/zip`;
            return {
                downloadUrl,
                headers: { ...headers, Accept: "application/vnd.github+json" },
                suggestedName: `gh-artifact-${artifactId}.zip`,
            };
        }
        if (releaseTag && assetName) {
            const relUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
                `/releases/tags/${encodeURIComponent(releaseTag)}`;
            const relRes = await fetch(relUrl, { headers });
            if (!relRes.ok) {
                throw new Error(`GitHub release lookup failed HTTP ${relRes.status}`);
            }
            const rel = (await relRes.json());
            const asset = (rel.assets ?? []).find((a) => a.name === assetName);
            if (!asset) {
                throw new Error(`Release asset '${assetName}' not found. Available: ${(rel.assets ?? []).map((a) => a.name).join(", ")}`);
            }
            return {
                downloadUrl: asset.url,
                headers: { ...headers, Accept: "application/octet-stream" },
                suggestedName: assetName,
            };
        }
        throw new Error("github requires artifactId, or releaseTag + assetName.");
    }
    throw new Error("Provide url, azureDevOps, or github artifact source.");
}
/** Download each artifact and publish its apps in order; stops at the first failed publish. */
async function publishArtifacts(artifacts, tenant, schemaUpdateMode, outputDir) {
    const dir = outputDir ?? join(defaultArtifactDir(), randomUUID());
    mkdirSync(dir, { recursive: true });
    const published = [];
    const mode = normalizeSchemaMode(schemaUpdateMode);
    for (let i = 0; i < artifacts.length; i++) {
        const art = artifacts[i];
        const resolved = await resolveArtifactDownload(art);
        const dest = join(dir, `${i}-${resolved.suggestedName}`);
        const dl = await downloadToFile(resolved.downloadUrl, dest, resolved.headers);
        let appPaths = [];
        if (dl.path.toLowerCase().endsWith(".app")) {
            appPaths = [dl.path];
        }
        else if (dl.path.toLowerCase().endsWith(".zip") ||
            (dl.contentType ?? "").includes("zip")) {
            const extractDir = join(dir, `extract-${i}`);
            const found = await extractAppsFromZip(dl.path, extractDir);
            if (art.appFileNames?.length) {
                appPaths = art.appFileNames.map((name) => {
                    const match = found.find((p) => basename(p).toLowerCase() === name.toLowerCase());
                    if (!match) {
                        throw new Error(`appFileName '${name}' not found in zip. Found: ${found.map((p) => basename(p)).join(", ")}`);
                    }
                    return match;
                });
            }
            else {
                // Stable order by basename
                appPaths = found.sort((a, b) => basename(a).localeCompare(basename(b)));
            }
        }
        else if (existsSync(dl.path) && readFileSync(dl.path).subarray(0, 2).toString() === "PK") {
            const extractDir = join(dir, `extract-${i}`);
            const found = await extractAppsFromZip(dl.path, extractDir);
            appPaths = art.appFileNames?.length
                ? art.appFileNames.map((name) => {
                    const match = found.find((p) => basename(p).toLowerCase() === name.toLowerCase());
                    if (!match)
                        throw new Error(`appFileName '${name}' not in zip`);
                    return match;
                })
                : found.sort((a, b) => basename(a).localeCompare(basename(b)));
        }
        else {
            // Assume raw .app even without extension
            appPaths = [dl.path];
        }
        for (const appPath of appPaths) {
            const result = await publishAppFile(appPath, { tenant, schemaUpdateMode: mode });
            published.push({ sourceIndex: i, appPath, ...result });
            if (!result.ok) {
                return {
                    stopped: true,
                    reason: `Publish failed for ${basename(appPath)} HTTP ${result.statusCode}`,
                    published,
                    outputDir: dir,
                };
            }
        }
    }
    return {
        ok: true,
        publishedCount: published.length,
        published,
        outputDir: dir,
    };
}
export function registerDevServicesTools(server) {
    // ── bc_dev_get_metadata ───────────────────────────────────────────────────
    server.registerTool("bc_dev_get_metadata", {
        title: "Get BC Developer Services metadata",
        description: "GET {developerBase}/dev/metadata — returns the environment's developer services metadata " +
            "(runtime version, etc.). On Alpaca, developerBase is derived from REST baseUrl by replacing " +
            "trailing 'rest' with 'dev', or from explicit developerBaseUrl.",
        inputSchema: {},
    }, async () => {
        const ctx = getAuthContext();
        const base = resolveDeveloperBaseUrl(ctx.conn);
        const res = await bcDevRequest("GET", "/dev/metadata", {
            accept: "application/json",
        });
        return json({
            developerBaseUrl: base,
            statusCode: res.status,
            durationMs: res.durationMs,
            metadata: res.body,
            ...(res.status >= 400 ? { error: res.body ?? res.rawText.slice(0, 500) } : {}),
        });
    });
    // ── bc_dev_get_symbols ────────────────────────────────────────────────────
    server.registerTool("bc_dev_get_symbols", {
        title: "Download BC symbol packages",
        description: "GET {developerBase}/dev/packages?publisher&appName&versionText&tenant — downloads symbol " +
            ".app packages to disk and returns the path + size (does NOT dump megabytes of base64).",
        inputSchema: {
            publisher: z.string().describe("Publisher, e.g. 'Microsoft'."),
            appName: z.string().describe("App name, e.g. 'Application' or 'System'."),
            versionText: z.string().describe("Version text, e.g. '28.0.0.0'."),
            tenant: z.string().optional().describe("Tenant id (default: onPremTenant or 'default')."),
            outputDir: z.string().optional().describe("Directory to write the package (default: OS temp)."),
            outputFileName: z.string().optional().describe("Optional file name override."),
        },
    }, async ({ publisher, appName, versionText, tenant, outputDir, outputFileName }) => {
        const ctx = getAuthContext();
        const tq = tenantQuery(ctx.conn, tenant);
        const params = new URLSearchParams({
            publisher,
            appName,
            versionText,
        });
        if (tq) {
            const tenantVal = tq.split("=")[1];
            params.set("tenant", decodeURIComponent(tenantVal));
        }
        const dir = outputDir ?? defaultSymbolsDir();
        mkdirSync(dir, { recursive: true });
        const fileName = outputFileName ??
            `${publisher.replace(/\W+/g, "_")}.${appName.replace(/\W+/g, "_")}.${versionText}.app`;
        const outPath = join(dir, fileName);
        const res = await bcDevRequest("GET", `/dev/packages?${params.toString()}`, {
            saveToPath: outPath,
            accept: "application/octet-stream",
        });
        if (res.status >= 400) {
            return json({
                error: `Symbol download failed HTTP ${res.status}`,
                statusCode: res.status,
                bodyPreview: res.rawText.slice(0, 400),
                ...(/is not accessible/i.test(res.rawText)
                    ? {
                        hint: "Business Central cannot open this tenant, so the dev endpoint and the API refuse every call, a publish too. " +
                            "One known cause is an app that is installed but not synchronized. Repair it on the server: " +
                            "Sync-NAVTenant or Sync-NAVApp for that tenant.",
                    }
                    : {}),
            });
        }
        return json({
            publisher,
            appName,
            versionText,
            statusCode: res.status,
            durationMs: res.durationMs,
            path: res.savedPath ?? outPath,
            bytes: res.savedBytes ?? 0,
            developerBaseUrl: resolveDeveloperBaseUrl(ctx.conn),
        });
    });
    // ── bc_dev_publish_app ────────────────────────────────────────────────────
    server.registerTool("bc_dev_publish_app", {
        title: "Publish .app via Developer Services",
        description: "POST multipart to {developerBase}/dev/apps?tenant&SchemaUpdateMode=… — the VS Code / Alpaca " +
            "dev publish path (verified HTTP 200 on Cosmo Alpaca). Accepts appPath on disk or appBase64+fileName. " +
            "Does not use Cosmo ExecDeployApp (feeds only); this is the multipart DEV endpoint. " +
            "A dev publish of a base app uninstalls its dependents — pass reinstallDependents=true to reinstall them afterwards.",
        inputSchema: {
            appPath: z.string().optional().describe("Path to a .app file on disk."),
            appBase64: z.string().optional().describe("Base64-encoded .app (prefer appPath for large files)."),
            fileName: z.string().optional().describe("File name when using appBase64 (default app.app)."),
            tenant: z.string().optional(),
            schemaUpdateMode: schemaUpdateModeEnum,
            ...reinstallSchema,
        },
    }, async ({ appPath, appBase64, fileName, tenant, schemaUpdateMode, ...reinstallArgs }) => {
        if (!appPath && !appBase64) {
            throw new Error("Provide appPath or appBase64.");
        }
        let pathToPublish = appPath;
        if (!pathToPublish && appBase64) {
            const dir = defaultArtifactDir();
            mkdirSync(dir, { recursive: true });
            pathToPublish = join(dir, fileName ?? "app.app");
            writeFileSync(pathToPublish, Buffer.from(appBase64, "base64"));
        }
        const result = await publishWithReinstall({ ...reinstallArgs, tenant }, () => publishAppFile(pathToPublish, {
            tenant,
            schemaUpdateMode: normalizeSchemaMode(schemaUpdateMode),
        }), (r) => r.ok === true);
        return json(result);
    });
    // ── bc_dev_build_runtime_package ──────────────────────────────────────────
    server.registerTool("bc_dev_build_runtime_package", {
        title: "Release build + runtime package (no internalsVisibleTo)",
        description: "One step: copy the AL project to a temp folder, remove internalsVisibleTo (and AS0081) from the " +
            "copy's app.json, compile with the local alc.exe + analyzers, publish through the dev endpoint of the " +
            "session's connection, then SSH into the Cosmo container (containerId) and run Get-NAVAppRuntimePackage. " +
            "Writes <Publisher>_<Name>_<Version>.app and .runtime.app side by side (default <projectPath>/output/release). " +
            "The working tree is never modified; schemaUpdateMode defaults to ForceSync here. " +
            "containerId must be the container the connection publishes to. " +
            "Publishing replaces the app in that container — a test app that relied on internalsVisibleTo stops " +
            "compiling against it until the test build is republished.",
        inputSchema: {
            projectPath: z.string().describe("AL project folder containing app.json (e.g. D:/Git/Private/bc-origo-bifrost-core/app)."),
            containerId: z.string().describe("Cosmo container id (see cosmo tools) — needed for SSH."),
            outputDir: z.string().optional().describe("Output folder for .app + .runtime.app (default <projectPath>/output/release)."),
            alcPath: z.string().optional().describe("alc.exe path (default AL_COMPILER_PATH, then newest VS Code AL extension)."),
            packageCachePath: z.string().optional().describe("Symbols folder (default <projectPath>/.alpackages)."),
            analyzers: z
                .array(z.enum(["CodeCop", "UICop", "AppSourceCop", "PerTenantExtensionCop"]))
                .optional()
                .describe("Analyzers for the compile (default CodeCop, UICop, AppSourceCop; [] for none)."),
            dropSuppressWarnings: z
                .array(z.string())
                .optional()
                .describe("Suppressions removed with internalsVisibleTo (default [\"AS0081\"])."),
            tenant: z.string().optional(),
            schemaUpdateMode: schemaUpdateModeEnum,
            sshUser: z.string().optional(),
            timeoutMs: z.number().int().positive().optional(),
        },
    }, async (input) => {
        const result = await buildRuntimePackage(input, async (appFile) => {
            const published = await publishAppFile(appFile, {
                tenant: input.tenant,
                schemaUpdateMode: input.schemaUpdateMode ?? "ForceSync",
            });
            return {
                ok: published.ok === true,
                statusCode: typeof published.statusCode === "number" ? published.statusCode : undefined,
                error: typeof published.error === "string" ? published.error : published.error ? JSON.stringify(published.error) : undefined,
            };
        });
        return json(result);
    });
    // ── bc_dev_publish_artifact ───────────────────────────────────────────────
    server.registerTool("bc_dev_publish_artifact", {
        title: "Publish .app from HTTPS / ADO / GitHub artifact",
        description: "Downloads .app (or a zip of apps) from an HTTPS URL, Azure DevOps build artifact, or " +
            "GitHub Actions artifact / release asset, then publishes via /dev/apps in order. " +
            "Supports an ordered list for dependency publish (Foundation → feature → tests). " +
            "Note: Cosmo ExecDeployApp only installs from NuGet|AzureDevOps feeds — this tool covers " +
            "GitHub Actions artifacts and arbitrary HTTPS .app URLs.",
        inputSchema: {
            artifacts: z
                .array(z.object({
                url: z.string().url().optional().describe("Direct HTTPS URL to .app or .zip."),
                azureDevOps: z
                    .object({
                    organization: z.string(),
                    project: z.string(),
                    buildId: z.union([z.number(), z.string()]),
                    artifactName: z.string(),
                    pat: z.string().optional().describe("Prefer ADO_PAT / AZURE_DEVOPS_EXT_PAT env over tool args."),
                })
                    .optional(),
                github: z
                    .object({
                    owner: z.string(),
                    repo: z.string(),
                    artifactId: z.union([z.number(), z.string()]).optional(),
                    releaseTag: z.string().optional(),
                    assetName: z.string().optional(),
                    token: z.string().optional().describe("Prefer GITHUB_TOKEN env over tool args."),
                })
                    .optional(),
                /** When the download is a zip with multiple apps, optional ordered .app file name filters. */
                appFileNames: z
                    .array(z.string())
                    .optional()
                    .describe("Ordered .app basenames to publish from a zip (dependency order)."),
            }))
                .min(1)
                .describe("Ordered artifact sources to download and publish."),
            tenant: z.string().optional(),
            schemaUpdateMode: schemaUpdateModeEnum,
            outputDir: z.string().optional(),
            ...reinstallSchema,
        },
    }, async ({ artifacts, tenant, schemaUpdateMode, outputDir, ...reinstallArgs }) => {
        const result = await publishWithReinstall({ ...reinstallArgs, tenant }, () => publishArtifacts(artifacts, tenant, schemaUpdateMode, outputDir), (r) => Array.isArray(r.published) && r.published.some((p) => p.ok === true));
        return json(result);
    });
    // ── bc_dev_uninstall_app ──────────────────────────────────────────────────
    server.registerTool("bc_dev_uninstall_app", {
        title: "Uninstall app via Automation API",
        description: "Uninstalls an extension using the Automation API bound action Microsoft.NAV.uninstall " +
            "(NOT DELETE /dev/apps — that returns 404 on Alpaca). " +
            "On 401/403 returns a clear error; fallback is SSH Uninstall-NavApp. " +
            "Container create/delete/start/stop belongs to Cosmo Alpaca VS Code tools, not this MCP.",
        inputSchema: {
            publisher: z.string().optional(),
            name: z.string().optional().describe("Extension display name."),
            versionText: z.string().optional().describe("e.g. 28.0.0.49"),
            appId: z.string().optional().describe("App id or packageId GUID."),
            packageId: z.string().optional().describe("Automation packageId if already known."),
            deleteExtensionData: z
                .boolean()
                .optional()
                .describe("If true, call uninstallAndDeleteExtensionData instead (via=ssh: Uninstall-NAVApp -DoNotSaveData)."),
            companyId: z.string().optional(),
            via: z
                .enum(["automation", "ssh"])
                .optional()
                .describe("automation (default): Automation API bound action. ssh: Uninstall-NAVApp inside the Cosmo container (needs containerId)."),
            containerId: z.string().optional().describe("Cosmo container id (via=ssh)."),
            clearSchema: z
                .boolean()
                .optional()
                .describe("via=ssh: also pass -ClearSchema (when the cmdlet supports it), which drops the app's tables. Implies deleteExtensionData."),
            tenant: z.string().optional().describe("via=ssh: tenant (default 'default')."),
            ...sshCommonSchema,
        },
    }, async ({ publisher, name, versionText, appId, packageId, deleteExtensionData, companyId, via, containerId, clearSchema, tenant, ...sshArgs }) => {
        if (via === "ssh") {
            if (!containerId?.trim())
                throw new Error("via=ssh needs containerId.");
            const script = buildUninstallScript({ appId: appId ?? packageId, name, publisher, version: versionText, tenant }, { doNotSaveData: Boolean(deleteExtensionData || clearSchema), clearSchema: Boolean(clearSchema) });
            return json(await runContainerScript(containerId.trim(), script, { label: "uninstall", ...sshArgs }));
        }
        const t = await resolveTarget({ companyId });
        let pkg = packageId;
        let matched = [];
        if (!pkg) {
            matched = await findExtensions(t.tenantId, t.environment, t.companyId, {
                publisher,
                name,
                versionText,
                appId,
            });
            if (!matched.length) {
                return json({
                    error: "No matching extension found via Automation API.",
                    filter: { publisher, name, versionText, appId },
                });
            }
            if (matched.length > 1 && !versionText && !appId) {
                return json({
                    error: "Multiple extensions matched; pass versionText or appId/packageId.",
                    matches: matched,
                });
            }
            pkg = matched[0].packageId;
        }
        const action = deleteExtensionData ? "uninstallAndDeleteExtensionData" : "uninstall";
        const res = await automationBoundAction(t.tenantId, t.environment, t.companyId, pkg, action);
        const authErr = automationAuthError(res.status, res.body);
        if (authErr) {
            return json({ error: authErr, statusCode: res.status, packageId: pkg });
        }
        return json({
            action,
            packageId: pkg,
            statusCode: res.status,
            durationMs: res.durationMs,
            ok: res.status >= 200 && res.status < 300,
            body: res.body,
            match: matched[0],
            ...(res.status >= 400
                ? {
                    error: `Automation ${action} failed HTTP ${res.status}. ` +
                        `Fallback: SSH Uninstall-NavApp. Body: ${res.rawText.slice(0, 400)}`,
                }
                : {}),
        });
    });
    // ── bc_dev_unpublish_app ──────────────────────────────────────────────────
    server.registerTool("bc_dev_unpublish_app", {
        title: "Unpublish app via Automation API",
        description: "Unpublishes an uninstalled extension via Automation API Microsoft.NAV.unpublish " +
            "(BC 25.4+; NOT DELETE /dev/apps). Extension should be uninstalled first. " +
            "On 401/403 returns a clear error; fallback is SSH Unpublish-NavApp. " +
            "Cosmo DeployApp installs from feeds — it does not uninstall/unpublish.",
        inputSchema: {
            publisher: z.string().optional(),
            name: z.string().optional(),
            versionText: z.string().optional(),
            appId: z.string().optional(),
            packageId: z.string().optional(),
            companyId: z.string().optional(),
        },
    }, async ({ publisher, name, versionText, appId, packageId, companyId }) => {
        const t = await resolveTarget({ companyId });
        let pkg = packageId;
        let matched = [];
        if (!pkg) {
            matched = await findExtensions(t.tenantId, t.environment, t.companyId, {
                publisher,
                name,
                versionText,
                appId,
            });
            if (!matched.length) {
                return json({
                    error: "No matching extension found via Automation API.",
                    filter: { publisher, name, versionText, appId },
                });
            }
            if (matched.length > 1 && !versionText && !appId) {
                return json({
                    error: "Multiple extensions matched; pass versionText or appId/packageId.",
                    matches: matched,
                });
            }
            pkg = matched[0].packageId;
            if (matched[0]?.isInstalled) {
                return json({
                    error: "Extension is still installed. Call bc_dev_uninstall_app first, then unpublish. " +
                        "Fallback: SSH Uninstall-NavApp then Unpublish-NavApp.",
                    match: matched[0],
                });
            }
        }
        const res = await automationBoundAction(t.tenantId, t.environment, t.companyId, pkg, "unpublish");
        const authErr = automationAuthError(res.status, res.body);
        if (authErr) {
            return json({ error: authErr, statusCode: res.status, packageId: pkg });
        }
        return json({
            action: "unpublish",
            packageId: pkg,
            statusCode: res.status,
            durationMs: res.durationMs,
            ok: res.status >= 200 && res.status < 300,
            body: res.body,
            match: matched[0],
            ...(res.status >= 400
                ? {
                    error: `Automation unpublish failed HTTP ${res.status} (requires BC 25.4+ and app uninstalled). ` +
                        `Fallback: SSH Unpublish-NavApp. Body: ${res.rawText.slice(0, 400)}`,
                }
                : {}),
        });
    });
    // ── bc_dev_install_app ────────────────────────────────────────────────────
    server.registerTool("bc_dev_install_app", {
        title: "Install a published app (Cosmo SSH or Automation API)",
        description: "Installs a published but uninstalled extension, e.g. the dependents a Foundation dev publish left uninstalled. " +
            "via=ssh (default when containerId is given): Sync-NAVApp + Install-NAVApp inside the Cosmo container; when another " +
            "version is installed or the tenant holds older data it runs Start-NAVAppDataUpgrade instead. " +
            "via=automation: Automation API extensions(<packageId>)/Microsoft.NAV.install. " +
            "Default version: the highest published one. Returns before/after app state.",
        inputSchema: {
            appId: z.string().optional().describe("App id GUID (preferred)."),
            name: z.string().optional().describe("Extension name, when appId is not known."),
            publisher: z.string().optional(),
            versionText: z.string().optional().describe("Exact version, e.g. 28.0.11.659 (default: highest published)."),
            tenant: z.string().optional().describe("Tenant (default 'default')."),
            via: z.enum(["automation", "ssh"]).optional(),
            containerId: z.string().optional().describe("Cosmo container id (via=ssh)."),
            syncMode: z
                .enum(["Add", "Development", "ForceSync"])
                .optional()
                .describe("via=ssh: Sync-NAVApp -Mode before installing (default Add)."),
            companyId: z.string().optional(),
            ...sshCommonSchema,
        },
    }, async ({ appId, name, publisher, versionText, tenant, via, containerId, syncMode, companyId, ...sshArgs }) => {
        const mode = via ?? (containerId?.trim() ? "ssh" : "automation");
        if (mode === "ssh") {
            if (!containerId?.trim())
                throw new Error("via=ssh needs containerId.");
            const script = buildInstallScript({ appId, name, publisher, version: versionText, tenant }, { install: true, syncMode });
            return json(await runContainerScript(containerId.trim(), script, { label: "install", ...sshArgs }));
        }
        const t = await resolveTarget({ companyId });
        return json(await installViaAutomation(t, { appId, name, publisher, versionText }));
    });
    // ── bc_dev_sync_app ───────────────────────────────────────────────────────
    server.registerTool("bc_dev_sync_app", {
        title: "Sync-NAVApp a published app (Cosmo SSH)",
        description: "Runs Sync-NAVApp for one published app version inside the Cosmo container (no install). " +
            "Modes: Add (default), Development, ForceSync, Clean. Clean drops the app's tables and data and needs confirm=true. " +
            "Returns before/after app state.",
        inputSchema: {
            containerId: z.string().describe("Cosmo container id."),
            appId: z.string().optional(),
            name: z.string().optional(),
            publisher: z.string().optional(),
            versionText: z.string().optional().describe("Default: highest published version."),
            tenant: z.string().optional(),
            mode: z.enum(["Add", "Development", "ForceSync", "Clean"]).optional(),
            confirm: z.boolean().optional().describe("Required (true) for mode=Clean."),
            ...sshCommonSchema,
        },
    }, async ({ containerId, appId, name, publisher, versionText, tenant, mode, confirm, ...sshArgs }) => {
        if (mode === "Clean" && confirm !== true) {
            throw new Error("mode=Clean deletes the app's tables and data on the tenant; pass confirm=true to proceed.");
        }
        const script = buildInstallScript({ appId, name, publisher, version: versionText, tenant }, { install: false, syncMode: mode });
        return json(await runContainerScript(containerId.trim(), script, { label: "sync", ...sshArgs }));
    });
    // ── bc_dev_clean_app_data ─────────────────────────────────────────────────
    server.registerTool("bc_dev_clean_app_data", {
        title: "Delete an app's data and schema on a tenant (Cosmo SSH)",
        description: "DESTRUCTIVE. Removes every trace of one app id's data on the tenant so an older version can install " +
            "(fixes 'a newer version ... was already installed' after that newer version was unpublished): uninstalls " +
            "installed versions with -DoNotSaveData (+ -ClearSchema when available), then Sync-NAVApp -Mode Clean " +
            "against a published version (versionText, else the highest). Needs one version of the app published: " +
            "publish the one you want first, then clean, then bc_dev_install_app. Requires appId (GUID) and confirm=true. " +
            "Returns before/after state including extensionDataVersion.",
        inputSchema: {
            containerId: z.string().describe("Cosmo container id."),
            appId: z.string().describe("App id GUID whose data is deleted."),
            confirm: z.literal(true).describe("Must be true: the app's tables and data are deleted."),
            versionText: z.string().optional().describe("Published version to run Sync-NAVApp -Mode Clean with (default: highest)."),
            tenant: z.string().optional(),
            ...sshCommonSchema,
        },
    }, async ({ containerId, appId, confirm, versionText, tenant, ...sshArgs }) => {
        if (confirm !== true)
            throw new Error("confirm=true is required.");
        if (!isGuid(appId))
            throw new Error("appId must be a GUID.");
        const script = buildCleanAppDataScript({ appId, version: versionText, tenant });
        return json(await runContainerScript(containerId.trim(), script, { label: "clean", ...sshArgs }));
    });
    // ── bc_dev_assign_premium_plan ───────────────────────────────────────────
    server.registerTool("bc_dev_assign_premium_plan", {
        title: "Assign the BC Premium plan to container users (Cosmo SSH)",
        description: "Gives users of a Cosmo BC container the Dynamics 365 Business Central Premium plan, so Company Information → " +
            "Experience = Premium works (a container has no Office 365, and Cosmo enablePremium alone leaves the user on " +
            "Essential: 'You cannot upgrade to the Premium experience because you do not have a Premium license'). " +
            "Same as BcContainerHelper -assignPremiumPlan: inserts a User Plan row (Plan ID 8e9002c0-a1d8-4465-b952-817d2948e6e2) " +
            "for each user's User Security ID in the tenant database with Invoke-Sqlcmd inside the container; idempotent " +
            "(skips users that already have it); the Essential row is left in place. Default users: every Enabled Full User " +
            "of the tenant. Returns per-user plans before/after. Afterwards sign in again and set Experience = Premium on " +
            "Company Information (the company Experience is not changed by this tool).",
        inputSchema: {
            containerId: z.string().describe("Cosmo container id."),
            userName: z
                .string()
                .optional()
                .describe("One BC user name (default: every Enabled user with a Full User licence type)."),
            tenant: z.string().optional().describe("Tenant id (default 'default')."),
            dryRun: z.boolean().optional().describe("Report current plans and what would be inserted, write nothing."),
            waitForServerSeconds: z
                .number()
                .int()
                .min(0)
                .max(1800)
                .optional()
                .describe("Wait up to this long for the server instance to list users (default 60)."),
            ...sshCommonSchema,
        },
    }, async ({ containerId, userName, tenant, dryRun, waitForServerSeconds, ...sshArgs }) => {
        if (!containerId?.trim())
            throw new Error("containerId is required.");
        return json(await assignPremiumPlan(containerId.trim(), { userName, tenant, dryRun, waitForServerSeconds, ...sshArgs }));
    });
    // ── bc_dev_run_tests ──────────────────────────────────────────────────────
    server.registerTool("bc_dev_run_tests", {
        title: "Run AL unit tests (Cosmo SSH / BcContainerHelper / native Client Services)",
        description: "Runs AL unit tests against the connected container. " +
            "Preferred: Cosmo SSH when cosmo_ssh_info has ipAddress+privateKey (available flag ignored — " +
            "available=false during Starting is OK). SSH as sshuser with privateKey (never logged) and " +
            "invoke Invoke-NavContainerTests / Run-TestsInBcContainer / Run-AlTests; brief retries on connect fail. " +
            "If ip/key missing it enables SSH and waits for it (ensureSsh, default on; allowRestart=true also " +
            "permits Stop→Start); the result's sshEnsure lists what was done. Only then a clear blocked error. " +
            "Cosmo has no /Container/Exec/{id} test-runner endpoint (only deployApp/appinfo/restartServerInstance/…). " +
            "mode=helper is local-docker only (containerName). " +
            "mode=local runs against a NATIVE (non-container) BC install: pwsh in the MCP host loads the BC Test Assemblies " +
            "(testAssembliesPath) and opens the web client's Client Services endpoint (clientServicesUrl, e.g. " +
            "http://host.docker.internal:8080/BC290/, + /cs?tenant=&company=); no SSH or docker. mode=auto picks local " +
            "for an on-prem connection without containerId/containerName when a web client URL is configured or derivable. " +
            "Reuses stdio/devConnection NavUserPassword auth. " +
            "Returns structured passed/failed/skipped + failure messages (not megabyte dumps). " +
            "Cosmo lifecycle tools stay separate (cosmo_*).",
        inputSchema: {
            extensionId: z
                .string()
                .optional()
                .describe("App id (GUID) of the test extension — runs tests in that app when supported."),
            testCodeunit: z
                .string()
                .optional()
                .describe("Optional test codeunit id, id filter (e.g. 96900..96962|96964..96999) or name filter. " +
                "Ids and id filters run through page 130455's TestCodeunitRange."),
            testCodeunitRange: z
                .string()
                .optional()
                .describe("Optional TestCodeunitRange for page 130455 (e.g. 50100..50199 or 50100..50149|50160..50199). " +
                "Wins over testCodeunit."),
            excludeCodeunits: z
                .array(z.number().int().positive())
                .optional()
                .describe("Test codeunit ids to leave out (e.g. codeunits that clear secrets on shared containers). Subtracted from " +
                "testCodeunitRange / the testCodeunit id filter, or — with only extensionId — from the extension's id ranges."),
            testRunnerCodeunitId: z
                .union([z.number().int().positive(), z.string().regex(/^\d+$/)])
                .optional()
                .describe("Test runner codeunit on page 130455: 130450 (isolation per codeunit, default) or 130451 (isolation disabled — " +
                "needed for codeunits with RequiredTestIsolation = Disabled, which otherwise fail with 'Sessions can only be started…')."),
            testIsolation: z
                .enum(["Disabled", "Codeunit"])
                .optional()
                .describe("Shorthand for testRunnerCodeunitId: Disabled → 130451, Codeunit → 130450."),
            requiredTestIsolation: z
                .enum(["None", "Disabled", "Codeunit", "Function"])
                .optional()
                .describe("Page 130455 filter: run only codeunits declaring this RequiredTestIsolation (pair Disabled with testIsolation=Disabled)."),
            testFunction: z.string().optional().describe("Optional test function name filter: ONE wildcard pattern (* and ?), compared as a whole; '|' does not work here."),
            testSuite: z.string().optional().describe("Test suite name (default DEFAULT). A named suite must already have test lines; the runner does not fill it."),
            language: z
                .enum(["en-US", "is-IS"])
                .optional()
                .describe("Language of the test session: en-US (default, 1033) or is-IS (1039). The user's language in My Settings does " +
                "NOT change it: without language every run is in English. The result returns the language used."),
            companyName: z
                .string()
                .optional()
                .describe("Company to run tests in (default: connection companyName or CRONUS IS)."),
            tenant: z.string().optional().describe("Tenant (default: onPremTenant or default)."),
            containerId: z
                .string()
                .optional()
                .describe("Cosmo container id — required for mode=ssh and for mode=auto on Cosmo (e.g. f0a4d51d4d47)."),
            containerName: z
                .string()
                .optional()
                .describe("Local docker BC container name (mode=helper only)."),
            mode: z
                .enum(["auto", "ssh", "helper", "local"])
                .optional()
                .describe("auto/ssh: Cosmo SSH path; helper: local docker only; local: native BC over Client Services (pwsh in the MCP host). " +
                "Default auto (local for on-prem connections without containerId when a web client URL is known)."),
            clientServicesUrl: z
                .string()
                .url()
                .optional()
                .describe("mode=local: web client base URL of the native BC instance (e.g. http://host.docker.internal:8080/BC290/). " +
                "Default: connection clientServicesUrl, else baseUrl host + instance on port MCP_BC_WEB_CLIENT_PORT (8080)."),
            testAssembliesPath: z
                .string()
                .optional()
                .describe("mode=local: folder (as seen by the MCP process) with the BC Test Assemblies " +
                "(Microsoft.Dynamics.Framework.UI.Client.dll). Default: connection testAssembliesPath, else MCP_BC_TEST_ASSEMBLIES_PATH."),
            sshUser: z
                .string()
                .optional()
                .describe("SSH username (default sshuser / COSMO_SSH_USER)."),
            detailed: z.boolean().optional().describe("Pass -detailed to the remote test helper (default true)."),
            timeoutMs: z
                .number()
                .optional()
                .describe("Kill the SSH/PowerShell run after this many ms (default 900000 = 15 min)."),
            ensureSsh: z
                .boolean()
                .optional()
                .describe("When SSH is missing, enable it and wait for it before running (default true)."),
            sshWaitSeconds: z
                .number()
                .optional()
                .describe("How long ensureSsh waits after enabling SSH (default BC_DEV_SSH_ENSURE_WAIT_S or 300)."),
            allowRestart: z
                .boolean()
                .optional()
                .describe("Let ensureSsh Stop → Start the container as a last resort (default false)."),
        },
    }, async (args) => {
        const ctx = getAuthContext();
        const language = resolveTestLanguage(args);
        const result = await runBcTests(args, ctx.conn);
        return json({ language, ...result });
    });
}
//# sourceMappingURL=devServices.js.map