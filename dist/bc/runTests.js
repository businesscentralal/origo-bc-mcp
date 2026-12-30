/**
 * bc_dev_run_tests — run AL unit tests against a connected BC container.
 *
 * Preferred path (Cosmo): GET /Container/Ssh/{id}; SSH is usable when
 * ipAddress AND privateKey are present (do NOT require available===true —
 * available=false is expected while the container is Starting after Stop→Start).
 * SSH as sshuser with privateKey; scp local run-tests.ps1 (+ vendored
 * PsTestFunctions.ps1 / ClientContext.ps1) to a remote temp path, then
 * `pwsh -NoProfile -File <remote>` (fallback: powershell.exe -File).
 * Do NOT pipe the script on stdin to `pwsh -Command -` (Cosmo Windows aborts
 * after the first Write-Host). Never log/echo the privateKey.
 *
 * Cosmo SSH lands **inside** the BC container (sshuser), not on a Docker host.
 * Host-side BcContainerHelper cmdlets (Invoke-NavContainerTests /
 * Run-TestsInBcContainer / Run-AlTests) are usually absent. When missing, the
 * remote script uses the **in-container Client Services** path (same approach
 * Run-TestsInBcContainer uses *inside* the container): Prompt.ps1, local NST
 * Client Services URL, New-ClientContext + Run-Tests from PsTestFunctions.
 * Option B (BC 27.5+/28): CLI Test Runner codeunit 130201 via Invoke-NAVCodeunit
 * if page 130455 is gone.
 *
 * When ip/key missing: return a clear error (do NOT silently fall back) with
 * Stop→Start recreate + create-with-sshEnabled=true hints. Retry briefly on
 * connect failure while the container is still Starting.
 *
 * Cosmo OpenAPI (Alpaca release) has NO /Container/Exec/{id}/… test runner —
 * only deployApp, appinfo, restartServerInstance, backup, dllCollection,
 * eventlog, prepareForBaseApp. mode=helper is explicit local-docker only.
 *
 * mode=local (native, non-container BC, e.g. the BC 29 install on the MCP host):
 * runs the same vendored PsTestFunctions / ClientContext with **pwsh inside the
 * MCP process's own host** (the Linux MCP container) against the web client's
 * Client Services endpoint (<clientServicesUrl>/cs?tenant=&company=). The BC
 * "Test Assemblies" (Microsoft.Dynamics.Framework.UI.Client.dll, netstandard2.0)
 * load in pwsh 7 on Linux. Credentials go to pwsh via environment variables,
 * never into the script file or any preview.
 */
import { acquireTestSlot } from "./testSlots.js";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { canConnectToSsh, ensureCosmoSsh, fetchCosmoSshInfo, sshUsable, wait, } from "../cosmo/ssh.js";
export { normalizeSshInfo, fetchCosmoSshInfo, sshUsable, wait } from "../cosmo/ssh.js";
/** Language of the test session. The runner used to open en-US always, whatever language the user had in My Settings. */
export const TEST_LANGUAGES = ["en-US", "is-IS"];
export function resolveTestLanguage(input) {
    const wanted = input.language?.trim();
    if (!wanted)
        return "en-US";
    const match = TEST_LANGUAGES.find((l) => l.toLowerCase() === wanted.toLowerCase());
    if (!match)
        throw new Error(`Unsupported test language '${wanted}'. Use one of: ${TEST_LANGUAGES.join(", ")}.`);
    return match;
}
export const NO_TESTS_RAN_HINT = "No test ran, so this is not a pass. Leave out testSuite unless that suite already has test lines (the runner never fills a new suite), " +
    "check extensionId and testCodeunitRange (a Business Central filter, '|' works), and give testFunction as ONE wildcard pattern without '|'.";
/** True when the run was read and holds no test at all: an empty selection must not look like a pass. */
export function noTestsRan(r) {
    if (r.passed === undefined && r.failed === undefined && r.skipped === undefined && r.errors === undefined)
        return false;
    return !r.passed && !r.failed && !r.skipped && !r.errors;
}
const COSMO_EXEC_TEST_NOTE = "Cosmo Alpaca OpenAPI has no /Container/Exec/{id} test-runner endpoint " +
    "(only deployApp, appinfo, restartServerInstance, backup, dllCollection, eventlog, prepareForBaseApp). " +
    "AL unit tests require SSH into the BC container; Cosmo SSH is in-container (Client Services / " +
    "PsTestFunctions), not host-side BcContainerHelper.";
const SSH_UNAVAILABLE_HINT = "Cosmo SSH credentials missing (need ipAddress + privateKey from cosmo_ssh_info). " +
    "Note: available=false during Starting is normal after Stop→Start — usable SSH is keyed off ip+privateKey, not available===true. " +
    "If both are absent: (1) cosmo_update_container state=Stop, then state=Start (or delete + cosmo_create_container with sshEnabled=true), " +
    "(2) re-check cosmo_ssh_info until ipAddressPresent and privateKeyPresent are true, " +
    "(3) retry bc_dev_run_tests. Standing bc28-is-grok may need a fresh create-with-sshEnabled=true. " +
    COSMO_EXEC_TEST_NOTE;
function truncate(s, max = 8000) {
    if (s.length <= max)
        return s;
    return `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]`;
}
function escPs(s) {
    return s.replace(/'/g, "''");
}
/** Test runner codeunits on page 130455 (Test Runner app). */
export const TEST_RUNNER_ISOLATION_CODEUNIT = 130450;
export const TEST_RUNNER_ISOLATION_DISABLED = 130451;
/** testRunnerCodeunitId wins; else testIsolation Disabled → 130451 / Codeunit → 130450; else none. */
export function resolveTestRunnerCodeunitId(input) {
    const explicit = String(input?.testRunnerCodeunitId ?? "").trim();
    if (explicit) {
        if (!/^\d+$/.test(explicit))
            throw new Error(`testRunnerCodeunitId must be a codeunit number, got '${explicit}'.`);
        return explicit;
    }
    if (input?.testIsolation === "Disabled")
        return String(TEST_RUNNER_ISOLATION_DISABLED);
    if (input?.testIsolation === "Codeunit")
        return String(TEST_RUNNER_ISOLATION_CODEUNIT);
    return "";
}
/** An AL filter over codeunit ids: numbers, `..` ranges and `|` alternatives only. */
const ID_FILTER_RE = /^\s*(\d+|\d*\s*\.\.\s*\d*)(\s*\|\s*(\d+|\d*\s*\.\.\s*\d*))*\s*$/;
export function isIdFilter(value) {
    return ID_FILTER_RE.test(value) && /\d/.test(value);
}
export function parseIdFilter(filter) {
    if (!isIdFilter(filter)) {
        throw new Error(`'${filter}' is not a codeunit id filter (use numbers, '..' ranges and '|').`);
    }
    return filter.split("|").map((raw) => {
        const part = raw.replace(/\s+/g, "");
        if (!part.includes("..")) {
            const n = Number(part);
            return { from: n, to: n };
        }
        const [a, b] = part.split("..");
        const from = a ? Number(a) : null;
        const to = b ? Number(b) : null;
        if (from !== null && to !== null && from > to)
            throw new Error(`Range '${part}' runs backwards.`);
        return { from, to };
    });
}
function formatInterval(i) {
    if (i.from !== null && i.from === i.to)
        return String(i.from);
    return `${i.from ?? ""}..${i.to ?? ""}`;
}
/** `filter` minus the excluded ids, as an AL filter (e.g. 96900..96999 minus 96963 → 96900..96962|96964..96999). */
export function subtractIds(filter, exclude) {
    const ex = [...new Set(exclude.filter((n) => Number.isInteger(n)))].sort((a, b) => a - b);
    const out = [];
    for (const iv of parseIdFilter(filter)) {
        let cur = { ...iv };
        for (const x of ex) {
            if (!cur)
                break;
            if ((cur.from !== null && x < cur.from) || (cur.to !== null && x > cur.to))
                continue;
            if (cur.from === null || x > cur.from)
                out.push({ from: cur.from, to: x - 1 });
            // Nothing of this interval is left when x was its upper end.
            cur = cur.to !== null && x + 1 > cur.to ? undefined : { from: x + 1, to: cur.to };
        }
        if (cur)
            out.push(cur);
    }
    return out.map(formatInterval).join("|");
}
/**
 * Page 130455 (Command Line Test Tool) loads codeunits in
 * TestCodeunitRangeFilter.OnValidate → SelectTestMethodsByRange.
 * TestCodeunit does not populate the suite. A numeric id (with ExtensionId set)
 * also fails the RunNextTest guard (`TestCodeunit` must be `*`) and the repeater
 * quick-filter matches nothing, so Run-Tests saves an empty `<testsuites/>`
 * after logging `Setting test codeunit range ''`.
 *
 * A numeric testCodeunit — or any id filter such as `96900..96962|96964..96999` — is therefore
 * applied as TestCodeunitRange on page 130455 and not also passed as TestCodeunit. Name/wildcard
 * filters still use TestCodeunit. An explicit testCodeunitRange wins. Other test pages keep the
 * original value.
 *
 * excludeCodeunits subtracts ids from that range. Without a range the remote script derives the
 * extension's id ranges from Get-NAVAppInfo (`excludeNeedsExtensionRange`).
 */
export function clientServicesCodeunitFilter(input) {
    const testCodeunit = String(input?.testCodeunit ?? "").trim();
    const explicitRange = String(input?.testCodeunitRange ?? "").trim().replace(/\s+/g, "");
    const numericId = /^\d+$/.test(testCodeunit) ? testCodeunit : "";
    const idFilter = !numericId && isIdFilter(testCodeunit) ? testCodeunit.replace(/\s+/g, "") : "";
    let testCodeunitRange = explicitRange || (numericId ? `${numericId}..${numericId}` : idFilter);
    // Numeric ids and id filters are carried by the range filter. Passing them as TestCodeunit
    // skips RunNextTest and the repeater path returns no rows.
    const testCodeunitOn130455 = numericId || idFilter ? "" : testCodeunit;
    const exclude = (input?.excludeCodeunits ?? []).filter((n) => Number.isInteger(n) && n > 0);
    let excludeNeedsExtensionRange = false;
    if (exclude.length) {
        if (testCodeunitOn130455) {
            throw new Error("excludeCodeunits cannot be combined with a codeunit name filter; use ids or a range.");
        }
        if (testCodeunitRange) {
            testCodeunitRange = subtractIds(testCodeunitRange, exclude);
            if (!testCodeunitRange)
                throw new Error("excludeCodeunits removes every codeunit in the range.");
        }
        else if (String(input?.extensionId ?? "").trim()) {
            excludeNeedsExtensionRange = true;
        }
        else {
            throw new Error("excludeCodeunits needs extensionId or a testCodeunitRange to subtract from.");
        }
    }
    return { testCodeunit, testCodeunitRange, testCodeunitOn130455, excludeNeedsExtensionRange };
}
function resolveSshUser(input) {
    return (input.sshUser?.trim() ||
        process.env.COSMO_SSH_USER?.trim() ||
        "sshuser");
}
export function parseJunit(xml) {
    const failures = [];
    let caseCount = 0;
    let caseFailed = 0;
    let caseErrors = 0;
    let caseSkipped = 0;
    // Prefer self-closing testcase so attrs never swallow the trailing "/"
    const caseRe = /<testcase\b([^>]*?)\/>|<testcase\b([^>]*)>([\s\S]*?)<\/testcase>/g;
    let m;
    while ((m = caseRe.exec(xml)) !== null) {
        caseCount++;
        const attrs = m[1] ?? m[2] ?? "";
        const body = m[3] ?? "";
        const name = attrs.match(/\bname="([^"]*)"/)?.[1] ?? "(unknown)";
        const classname = attrs.match(/\bclassname="([^"]*)"/)?.[1];
        if (/<skipped\b/.test(body))
            caseSkipped++;
        if (/<failure\b/.test(body))
            caseFailed++;
        else if (/<error\b/.test(body))
            caseErrors++;
        const fail = body.match(/<(?:failure|error)\b[^>]*message="([^"]*)"[^>]*(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/);
        if (fail) {
            const message = (fail[1] || fail[2] || "failed").trim().slice(0, 500);
            failures.push({ name, message, classname });
        }
    }
    if (caseCount > 0) {
        // Count the <testcase> elements themselves: the BC test runner writes tests="0" and the real
        // count in total="N" on <testsuite>, and a run over several codeunits has one suite each.
        const failed = caseFailed + caseErrors;
        const passed = Math.max(0, caseCount - failed - caseSkipped);
        return { passed, failed, skipped: caseSkipped, errors: caseErrors, failures: failures.slice(0, 50) };
    }
    // No <testcase> elements: fall back to the suite attributes, summed over every <testsuite>.
    const sumAttr = (attr) => [...xml.matchAll(new RegExp(`<testsuite\\b[^>]*\\b${attr}="(\\d+)"`, "g"))].reduce((s, a) => s + Number(a[1]), 0);
    const tests = Math.max(sumAttr("tests"), sumAttr("total"));
    const failuresN = sumAttr("failures");
    const errorsN = sumAttr("errors");
    const skippedN = sumAttr("skipped");
    const failed = failuresN + errorsN;
    const passed = Math.max(0, tests - failed - skippedN);
    return { passed, failed, skipped: skippedN, errors: errorsN, failures: failures.slice(0, 50) };
}
/** Known AL test-tool page / codeunit ids — never treat as failure counts. */
const KNOWN_TEST_TOOL_IDS = new Set([
    "130455",
    "130202",
    "130203",
    "130409",
    "130201",
]);
function isBareTestToolId(s) {
    return KNOWN_TEST_TOOL_IDS.has(s.trim());
}
/** Parse BcContainerHelper / AL test console lines into counts + failure messages. */
export function parseConsoleSummary(text) {
    const failures = [];
    for (const line of text.split(/\r?\n/)) {
        // MCP diagnostics like "[MCP] testPage 130455 failed: ..." are not test failures.
        if (/\[MCP\].*\btestPage\b/i.test(line))
            continue;
        const m = /(?:^|[\s])(?:Failed|Error)\s*[:\-]\s*(.+?)$/i.exec(line);
        if (!m)
            continue;
        const raw = m[1].trim();
        if (!raw || isBareTestToolId(raw))
            continue;
        // "Failed: 1" summary lines are counts, not named failures
        if (/^\d+$/.test(raw))
            continue;
        failures.push({ name: raw.slice(0, 200), message: raw.slice(0, 500) });
        if (failures.length >= 50)
            break;
    }
    const passed = Number(text.match(/\bPassed\s*[:=]\s*(\d+)/i)?.[1]) ||
        Number(text.match(/\b(\d+)\s+passed\b/i)?.[1]) ||
        undefined;
    const failedExplicit = Number(text.match(/\bFailed\s*[:=]\s*(\d+)/i)?.[1]) || undefined;
    // Avoid "testPage 130455 failed" → failed=130455 via \b(\d+)\s+failed\b
    let failedLoose;
    const looseRe = /\b(\d+)\s+failed\b/gi;
    let lm;
    while ((lm = looseRe.exec(text)) !== null) {
        const n = Number(lm[1]);
        const id = String(lm[1]);
        if (KNOWN_TEST_TOOL_IDS.has(id) || n >= 10_000)
            continue;
        // Prefer a count that appears as a summary, not a page id
        failedLoose = n;
        break;
    }
    const failed = failedExplicit || failedLoose || (failures.length || undefined);
    const skipped = Number(text.match(/\bSkipped\s*[:=]\s*(\d+)/i)?.[1]) ||
        Number(text.match(/\b(\d+)\s+skipped\b/i)?.[1]) ||
        undefined;
    return { passed, failed, skipped, failures };
}
export function runProcess(command, args, opts) {
    const start = Date.now();
    return new Promise((resolve) => {
        const child = spawn(command, args, {
            env: { ...process.env, ...opts.env },
            windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
            try {
                child.kill("SIGTERM");
            }
            catch {
                /* ignore */
            }
            stderr += `\n[MCP] timed out after ${opts.timeoutMs}ms\n`;
        }, opts.timeoutMs);
        child.stdout?.on("data", (b) => {
            stdout += b.toString("utf8");
        });
        child.stderr?.on("data", (b) => {
            stderr += b.toString("utf8");
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - start });
        });
        child.on("error", (err) => {
            clearTimeout(timer);
            resolve({
                exitCode: 1,
                stdout,
                stderr: `${stderr}\n${err.message}`,
                durationMs: Date.now() - start,
            });
        });
    });
}
/** Resolve vendored PsTestFunctions + ClientContext next to compiled JS (or src checkout). */
export function resolvePsTestHelperPaths() {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
        join(here, "pstest"),
        join(here, "..", "..", "src", "bc", "pstest"),
        join(process.cwd(), "src", "bc", "pstest"),
        join(process.cwd(), "dist", "bc", "pstest"),
    ];
    for (const dir of candidates) {
        const ps = join(dir, "PsTestFunctions.ps1");
        const cc = join(dir, "ClientContext.ps1");
        if (existsSync(ps) && existsSync(cc)) {
            return { psTestFunctions: ps, clientContext: cc };
        }
    }
    return {};
}
/**
 * Remote PowerShell for Cosmo SSH (inside BC container).
 * Prefer host helpers if present; else in-container Client Services / PsTestFunctions.
 */
export function buildRemoteTestScript(input, conn, opts) {
    const company = input.companyName?.trim() || conn.companyName?.trim() || "CRONUS IS";
    const tenant = input.tenant?.trim() || conn.onPremTenant || "default";
    const suite = input.testSuite?.trim() || "DEFAULT";
    const user = conn.user || "";
    const pass = conn.key || "";
    const remotePs = opts?.remotePsTestFunctions || "";
    const remoteCc = opts?.remoteClientContext || "";
    const codeunitFilter = clientServicesCodeunitFilter(input);
    const testRunnerCodeunitId = resolveTestRunnerCodeunitId(input);
    const requiredIsolation = input.requiredTestIsolation ?? "";
    const exclude = (input.excludeCodeunits ?? []).filter((n) => Number.isInteger(n) && n > 0);
    const lines = [
        "$ErrorActionPreference = 'Continue'",
        "Write-Host '[MCP] bc_dev_run_tests remote start'",
        "Write-Host '[MCP] Cosmo SSH is typically inside the BC container (not a Docker host).'",
        `$companyName = '${escPs(company)}'`,
        `$tenant = '${escPs(tenant)}'`,
        `$testSuite = '${escPs(suite)}'`,
        `$extensionId = '${escPs(input.extensionId || "")}'`,
        `$testCodeunit = '${escPs(codeunitFilter.testCodeunit)}'`,
        `$testCodeunitRange = '${escPs(codeunitFilter.testCodeunitRange)}'`,
        `$testCodeunitOn130455 = '${escPs(codeunitFilter.testCodeunitOn130455)}'`,
        `$testFunction = '${escPs(input.testFunction || "")}'`,
        `$testRunnerCodeunitId = '${escPs(testRunnerCodeunitId)}'`,
        `$requiredTestIsolation = '${escPs(requiredIsolation)}'`,
        `$excludeCodeunits = @(${exclude.join(",")})`,
        `$excludeNeedsExtensionRange = $${codeunitFilter.excludeNeedsExtensionRange ? "true" : "false"}`,
        `$user = '${escPs(user)}'`,
        `$passPlain = '${escPs(pass)}'`,
        `$uploadedPsTest = '${escPs(remotePs)}'`,
        `$uploadedClientCtx = '${escPs(remoteCc)}'`,
        `$cred = $null`,
        `if ($user -and $passPlain) { $cred = New-Object pscredential($user, (ConvertTo-SecureString $passPlain -AsPlainText -Force)) }`,
        `$junit = Join-Path $env:TEMP ('mcp-al-tests-' + [guid]::NewGuid().ToString() + '.xml')`,
        `# Load container NAV Management if present (Cosmo in-container)`,
        `if (Test-Path 'C:\\Run\\Prompt.ps1') {`,
        `  Write-Host '[MCP] Dot-sourcing C:\\Run\\Prompt.ps1'`,
        `  . 'C:\\Run\\Prompt.ps1'`,
        `}`,
        `# --- excludeCodeunits without a range: extension id ranges minus the excluded ids ---`,
        `function Get-McpRangeMinus([array]$ranges, [long[]]$excl) {`,
        `  $parts = New-Object System.Collections.Generic.List[string]`,
        `  $sorted = @($excl | Sort-Object -Unique)`,
        `  foreach ($r in $ranges) {`,
        `    $cur = [long]$r[0]; $to = [long]$r[1]`,
        `    foreach ($x in $sorted) {`,
        `      if ($x -lt $cur -or $x -gt $to) { continue }`,
        `      if ($x -gt $cur) { if (($x - 1) -eq $cur) { $parts.Add("$cur") } else { $parts.Add("$cur..$($x - 1)") } }`,
        `      $cur = $x + 1`,
        `    }`,
        `    if ($cur -le $to) { if ($cur -eq $to) { $parts.Add("$cur") } else { $parts.Add("$cur..$to") } }`,
        `  }`,
        `  return ($parts -join '|')`,
        `}`,
        `if ($excludeNeedsExtensionRange) {`,
        `  $ranges = @()`,
        `  try {`,
        `    $siR = 'BC'`,
        `    if (Get-Command Get-NAVServerInstance -ErrorAction SilentlyContinue) { $i = Get-NAVServerInstance | Select-Object -First 1; if ($i) { $siR = ($i.ServerInstance -replace '^.*\\$', '') } }`,
        `    $appInfo = Get-NAVAppInfo -ServerInstance $siR -Id $extensionId -ErrorAction Stop | Sort-Object { [version]"$($_.Version)" } -Descending | Select-Object -First 1`,
        `    foreach ($ir in @($appInfo.IdRanges)) {`,
        `      $from = @($ir.MinObjectId, $ir.FromObjectId, $ir.From, $ir.Start) | Where-Object { $_ -ne $null } | Select-Object -First 1`,
        `      $to = @($ir.MaxObjectId, $ir.ToObjectId, $ir.To, $ir.End) | Where-Object { $_ -ne $null } | Select-Object -First 1`,
        `      if ($from -ne $null -and $to -ne $null) { $ranges += ,@([long]$from, [long]$to) }`,
        `    }`,
        `  } catch { Write-Host "[MCP] Get-NAVAppInfo for extension id ranges failed: $($_.Exception.Message)" }`,
        `  if (-not $ranges.Count) {`,
        `    Write-Host '[MCP] excludeCodeunits: could not read the extension id ranges; pass testCodeunitRange (e.g. 96900..96999) together with excludeCodeunits.'`,
        `    exit 4`,
        `  }`,
        `  $testCodeunitRange = Get-McpRangeMinus $ranges $excludeCodeunits`,
        `  Write-Host "[MCP] excludeCodeunits: extension ranges minus $($excludeCodeunits -join ',') -> TestCodeunitRange '$testCodeunitRange'"`,
        `  if (-not $testCodeunitRange) { Write-Host '[MCP] excludeCodeunits removes every codeunit of the extension.'; exit 4 }`,
        `}`,
        `# --- Path 1: host-side BcContainerHelper cmdlets (rare on Cosmo SSH) ---`,
        `# Run-TestsInBcContainer / Invoke-NavContainerTests drive a container through docker, so they only work on a`,
        `# docker host. Inside a Cosmo container BcContainerHelper can be present (Path 2 installs it to extract`,
        `# PsTestFunctions when the scp upload fails) while docker is not - using them there fails every later run.`,
        `$hasDocker = [bool](Get-Command docker -ErrorAction SilentlyContinue)`,
        `$dockerOnly = @('Invoke-NavContainerTests','Run-TestsInBcContainer')`,
        `$cmd = $null`,
        `foreach ($name in @('Invoke-NavContainerTests','Run-TestsInBcContainer','Run-AlTests','Invoke-ALTests')) {`,
        `  if (-not $hasDocker -and $dockerOnly -contains $name) { continue }`,
        `  if (Get-Command $name -ErrorAction SilentlyContinue) { $cmd = $name; break }`,
        `  if (Get-Module -ListAvailable BcContainerHelper) { Import-Module BcContainerHelper -ErrorAction SilentlyContinue; if (Get-Command $name -ErrorAction SilentlyContinue) { $cmd = $name; break } }`,
        `}`,
        `if ($cmd) {`,
        `  Write-Host "[MCP] Using host helper $cmd"`,
        `  $params = @{ detailed = $true; returnTrueIfAllPassed = $true }`,
        `  if ($cred) { $params.credential = $cred }`,
        `  if ($tenant) { $params.tenant = $tenant }`,
        `  if ($companyName) { $params.companyName = $companyName }`,
        `  if ($testSuite) { $params.testSuite = $testSuite }`,
        `  if ($extensionId) { $params.extensionId = $extensionId }`,
        `  $cmdParams = (Get-Command $cmd).Parameters`,
        `  if ($testCodeunitRange -and $cmdParams.ContainsKey('testCodeunitRange')) { $params.testCodeunitRange = $testCodeunitRange; if ($testCodeunitOn130455) { $params.testCodeunit = $testCodeunitOn130455 } }`,
        `  elseif ($testCodeunit) { $params.testCodeunit = $testCodeunit }`,
        `  if ($testRunnerCodeunitId -and $cmdParams.ContainsKey('testRunnerCodeunitId')) { $params.testRunnerCodeunitId = $testRunnerCodeunitId }`,
        `  if ($requiredTestIsolation -and $cmdParams.ContainsKey('requiredTestIsolation')) { $params.requiredTestIsolation = $requiredTestIsolation }`,
        `  if ($testFunction) { $params.testFunction = $testFunction }`,
        `  if ($cmdParams.ContainsKey('culture')) { $params.culture = '${resolveTestLanguage(input)}' }`,
        ...(resolveTestLanguage(input) === "en-US"
            ? []
            : [`  else { Write-Host "[MCP] $cmd cannot set the session language; not running the tests in en-US instead."; exit 4 }`]),
        `  try { $params.JUnitResultFileName = $junit } catch { }`,
        `  if ($cmd -eq 'Run-TestsInBcContainer' -or $cmd -eq 'Invoke-NavContainerTests') {`,
        `    $cn = $env:COMPUTERNAME`,
        `    if (Get-Command Get-BCContainer -ErrorAction SilentlyContinue) {`,
        `      if (Get-BCContainer -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq $cn }) { $params.containerName = $cn }`,
        `    }`,
        `    elseif (Get-Command docker -ErrorAction SilentlyContinue) {`,
        `      $dn = docker ps --format '{{.Names}}' 2>$null | Select-Object -First 1`,
        `      if ($dn) { $params.containerName = $dn }`,
        `    }`,
        `  }`,
        `  $allPassed = & $cmd @params`,
        `  if (Test-Path $junit) { Write-Host "[MCP_JUNIT_BEGIN]"; Get-Content -Raw $junit; Write-Host "[MCP_JUNIT_END]" }`,
        `  if ($allPassed -eq $false) { Write-Host '[MCP] Some tests failed'; exit 2 }`,
        `  Write-Host '[MCP] Tests finished (host helper)'; exit 0`,
        `}`,
        `Write-Host '[MCP] No Invoke-NavContainerTests / Run-TestsInBcContainer / Run-AlTests on SSH host — using in-container Client Services path.'`,
        `# --- Path 2 (Option A): Client Services + PsTestFunctions (inside container) ---`,
        `function Get-McpPsTestScripts {`,
        `  $dest = Join-Path $env:TEMP ('mcp-pstest-' + [guid]::NewGuid().ToString())`,
        `  New-Item -ItemType Directory -Path $dest -Force | Out-Null`,
        `  $psDest = Join-Path $dest 'PsTestFunctions.ps1'`,
        `  $ccDest = Join-Path $dest 'ClientContext.ps1'`,
        `  if ($uploadedPsTest -and $uploadedClientCtx -and (Test-Path $uploadedPsTest) -and (Test-Path $uploadedClientCtx)) {`,
        `    Copy-Item -Force $uploadedPsTest $psDest`,
        `    Copy-Item -Force $uploadedClientCtx $ccDest`,
        `    Write-Host '[MCP] Using scp-uploaded PsTestFunctions + ClientContext'`,
        `    return @{ Ps = $psDest; Cc = $ccDest; Dir = $dest }`,
        `  }`,
        `  Write-Host '[MCP] Install-Module BcContainerHelper -Force (extract PsTestFunctions)'`,
        `  try {`,
        `    Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -ErrorAction SilentlyContinue | Out-Null`,
        `    Set-PSRepository -Name PSGallery -InstallationPolicy Trusted -ErrorAction SilentlyContinue`,
        `    Install-Module BcContainerHelper -Force -Scope CurrentUser -AllowClobber -ErrorAction Stop`,
        `  } catch {`,
        `    Write-Host "[MCP] Install-Module BcContainerHelper failed: $($_.Exception.Message)"`,
        `  }`,
        `  $mod = Get-Module -ListAvailable BcContainerHelper | Sort-Object Version -Descending | Select-Object -First 1`,
        `  if (-not $mod) { return $null }`,
        `  $root = Split-Path -Parent $mod.Path`,
        `  $candidates = @(`,
        `    (Join-Path $root 'AppHandling\\PsTestFunctions.ps1'),`,
        `    (Join-Path $root 'PsTestFunctions.ps1')`,
        `  )`,
        `  $psSrc = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1`,
        `  $ccSrc = @(`,
        `    (Join-Path $root 'AppHandling\\ClientContext.ps1'),`,
        `    (Join-Path $root 'ClientContext.ps1')`,
        `  ) | Where-Object { Test-Path $_ } | Select-Object -First 1`,
        `  if (-not $psSrc -or -not $ccSrc) {`,
        `    Write-Host "[MCP] BcContainerHelper at $root but PsTestFunctions/ClientContext not found"`,
        `    return $null`,
        `  }`,
        `  Copy-Item -Force $psSrc $psDest`,
        `  Copy-Item -Force $ccSrc $ccDest`,
        `  Write-Host "[MCP] Extracted PsTestFunctions from BcContainerHelper $($mod.Version)"`,
        `  return @{ Ps = $psDest; Cc = $ccDest; Dir = $dest }`,
        `}`,
        `$scripts = Get-McpPsTestScripts`,
        `$clientServicesOk = $false`,
        `$lastCsError = ''`,
        `if ($scripts) {`,
        `  try {`,
        `    $serviceItem = Get-Item 'C:\\Program Files\\Microsoft Dynamics NAV\\*\\Service' -ErrorAction Stop | Select-Object -First 1`,
        `    $serviceDir = $serviceItem.FullName`,
        `    $newton = Join-Path $serviceDir 'Management\\Newtonsoft.Json.dll'`,
        `    if (-not (Test-Path $newton)) { $newton = Join-Path $serviceDir 'Newtonsoft.Json.dll' }`,
        `    $newton = (Get-Item $newton -ErrorAction Stop).FullName`,
        `    $clientDll = 'C:\\Test Assemblies\\Microsoft.Dynamics.Framework.UI.Client.dll'`,
        `    if (-not (Test-Path $clientDll)) {`,
        `      $alt = Get-ChildItem 'C:\\Program Files\\Microsoft Dynamics NAV' -Recurse -Filter 'Microsoft.Dynamics.Framework.UI.Client.dll' -ErrorAction SilentlyContinue | Select-Object -First 1`,
        `      if ($alt) { $clientDll = $alt.FullName }`,
        `    }`,
        `    if (-not (Test-Path $clientDll)) { throw "Microsoft.Dynamics.Framework.UI.Client.dll not found (expected under C:\\Test Assemblies)" }`,
        `    $customConfigFile = Join-Path $serviceDir 'CustomSettings.config'`,
        `    [xml]$customConfig = [System.IO.File]::ReadAllText($customConfigFile)`,
        `    $publicWebBaseUrl = $customConfig.SelectSingleNode("//appSettings/add[@key='PublicWebBaseUrl']").Value.TrimEnd('/')`,
        `    $authType = $customConfig.SelectSingleNode("//appSettings/add[@key='ClientServicesCredentialType']").Value`,
        `    if (-not $authType) { $authType = 'NavUserPassword' }`,
        `    $uri = [Uri]::new($publicWebBaseUrl)`,
        `    $csPortNode = $customConfig.SelectSingleNode("//appSettings/add[@key='ClientServicesPort']")`,
        `    $csPort = if ($csPortNode -and $csPortNode.Value) { $csPortNode.Value } else { $uri.Port }`,
        `    $pathBase = $uri.AbsolutePath.TrimEnd('/')`,
        `    # Prefer https://localhost (Cosmo usessl=y) after trust-any; also try without company query.`,
        `    $serviceUrls = New-Object System.Collections.Generic.List[string]`,
        `    $httpsWithCompany = "https://localhost:$($uri.Port)$pathBase/cs?tenant=$tenant"`,
        `    if ($companyName) { $httpsWithCompany += "&company=$([Uri]::EscapeDataString($companyName))" }`,
        `    [void]$serviceUrls.Add($httpsWithCompany)`,
        `    $httpsNoCompany = "https://localhost:$($uri.Port)$pathBase/cs?tenant=$tenant"`,
        `    if ($httpsNoCompany -ne $httpsWithCompany) { [void]$serviceUrls.Add($httpsNoCompany) }`,
        `    if ($uri.Scheme -eq 'https' -or [int]$csPort -ne [int]$uri.Port) {`,
        `      $httpAlt = "http://localhost:$csPort$pathBase/cs?tenant=$tenant"`,
        `      if ($companyName) { $httpAlt += "&company=$([Uri]::EscapeDataString($companyName))" }`,
        `      if (-not $serviceUrls.Contains($httpAlt)) { [void]$serviceUrls.Add($httpAlt) }`,
        `    }`,
        `    Write-Host "[MCP] Client Services URL candidates (auth=$authType): $($serviceUrls -join ' | ')"`,
        `    . $scripts.Ps -newtonSoftDllPath $newton -clientDllPath $clientDll -clientContextScriptPath $scripts.Cc`,
        `    # Always trust localhost / Cosmo self-signed certs for this process.`,
        `    # Disable-SslVerification may be missing when only vendored PsTest is present (no full BcContainerHelper module).`,
        `    # pwsh/.NET: never use Framework-only ICertificatePolicy (CS0246). Prefer vendored Disable-SslVerification`,
        `    # (ServicePointManager delegate) plus ClientContext HttpClient handler trust (see ClientContext.ps1).`,
        `    Write-Host '[MCP] Enabling process-level SSL trust-any (pwsh-safe; no ICertificatePolicy)'`,
        `    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12`,
        `    if (Get-Command Disable-SslVerification -ErrorAction SilentlyContinue) {`,
        `      try { Disable-SslVerification; Write-Host '[MCP] Disable-SslVerification OK' } catch { Write-Host "[MCP] Disable-SslVerification failed: $($_.Exception.Message)" }`,
        `    } else {`,
        `      try {`,
        `        if (-not ([System.Management.Automation.PSTypeName]'McpSslVerification').Type) {`,
        `          Add-Type @'`,
        `using System.Net;`,
        `using System.Net.Security;`,
        `using System.Security.Cryptography.X509Certificates;`,
        `public static class McpSslVerification {`,
        `  public static bool Callback(object sender, X509Certificate certificate, X509Chain chain, SslPolicyErrors sslPolicyErrors) { return true; }`,
        `  public static void Disable() { ServicePointManager.ServerCertificateValidationCallback = Callback; }`,
        `}`,
        `'@`,
        `        }`,
        `        [McpSslVerification]::Disable()`,
        `        Write-Host '[MCP] McpSslVerification ServicePointManager callback set'`,
        `      } catch {`,
        `        Write-Host "[MCP] McpSslVerification skipped: $($_.Exception.Message)"`,
        `        [Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }`,
        `      }`,
        `    }`,
        `    $pagesToTry = @(130455, 130202, 130203, 130409)`,
        `    $interactionTimeout = [timespan]::FromMinutes(10)`,
        `    foreach ($serviceUrl in $serviceUrls) {`,
        `      if ($clientServicesOk) { break }`,
        `      Write-Host "[MCP] Trying Client Services URL: $serviceUrl"`,
        `      foreach ($testPage in $pagesToTry) {`,
        `        $clientContext = $null`,
        `        try {`,
        `          Write-Host "[MCP] New-ClientContext + Run-Tests testPage=$testPage"`,
        `          [Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }`,
        `          if (Get-Command Disable-SslVerification -ErrorAction SilentlyContinue) { try { Disable-SslVerification } catch { } }`,
        `          $clientContext = New-ClientContext -serviceUrl $serviceUrl -auth $authType -credential $cred -interactionTimeout $interactionTimeout -culture '${resolveTestLanguage(input)}'`,
        `          $rtParams = @{`,
        `            clientContext = $clientContext`,
        `            TestSuite = $testSuite`,
        `            detailed = $true`,
        `            testPage = $testPage`,
        `            JUnitResultFileName = $junit`,
        `          }`,
        `          if ($extensionId) { $rtParams.ExtensionId = $extensionId }`,
        `          if ($testPage -eq 130455) {`,
        `            # Range filter loads the codeunit. A numeric TestCodeunit skips RunNextTest`,
        `            # and the repeater quick-filter returns an empty suite.`,
        `            if ($testCodeunitRange) { $rtParams.TestCodeunitRange = $testCodeunitRange }`,
        `            if ($testCodeunitOn130455) { $rtParams.TestCodeunit = $testCodeunitOn130455 }`,
        `            if ($testRunnerCodeunitId) { $rtParams.testRunnerCodeunitId = $testRunnerCodeunitId }`,
        `            if ($requiredTestIsolation) { $rtParams.requiredTestIsolation = $requiredTestIsolation }`,
        `            Write-Host "[MCP] Page 130455 filters TestCodeunitRange='$testCodeunitRange' TestCodeunit='$testCodeunitOn130455' TestRunner='$testRunnerCodeunitId' RequiredTestIsolation='$requiredTestIsolation'"`,
        `          } elseif ($testCodeunit) {`,
        `            $rtParams.TestCodeunit = $testCodeunit`,
        `          }`,
        `          if ($testFunction) { $rtParams.TestFunction = $testFunction }`,
        `          $allPassed = Run-Tests @rtParams`,
        `          $clientServicesOk = $true`,
        `          if (Test-Path $junit) { Write-Host "[MCP_JUNIT_BEGIN]"; Get-Content -Raw $junit; Write-Host "[MCP_JUNIT_END]" }`,
        `          if ($allPassed -eq $false) { Write-Host '[MCP] Some tests failed'; exit 2 }`,
        `          Write-Host '[MCP] Tests finished (Client Services / PsTestFunctions)'; exit 0`,
        `        } catch {`,
        `          $lastCsError = $_.Exception.Message`,
        `          Write-Host "[MCP] testPage $testPage failed: $lastCsError"`,
        `          if ($_.ScriptStackTrace) { Write-Host $_.ScriptStackTrace }`,
        `        } finally {`,
        `          if ($clientContext -and (Get-Command Remove-ClientContext -ErrorAction SilentlyContinue)) {`,
        `            try { Remove-ClientContext -clientContext $clientContext } catch { }`,
        `          }`,
        `        }`,
        `        if ($clientServicesOk) { break }`,
        `      }`,
        `    }`,
        `  } catch {`,
        `    $lastCsError = $_.Exception.Message`,
        `    Write-Host "[MCP] Client Services path setup failed: $lastCsError"`,
        `  }`,
        `} else {`,
        `  Write-Host '[MCP] Could not obtain PsTestFunctions.ps1 / ClientContext.ps1 (scp upload missing and Install-Module failed).'`,
        `}`,
        `# --- Path 3 (Option B): BC 27.5+/28 CLI Test Runner codeunit 130201 ---`,
        `Write-Host '[MCP] Option B: Invoke-NAVCodeunit CLI Test Runner (codeunit 130201 / TestRunner-Internal)'`,
        `Write-Host '[MCP] Note: page 130455 was removed in BC 27.5+; codeunit 130201 is the documented replacement. This path is best-effort via Invoke-NAVCodeunit (no rich JUnit from Snap unless the codeunit writes results).'`,
        `if (Get-Command Invoke-NAVCodeunit -ErrorAction SilentlyContinue) {`,
        `  try {`,
        `    $si = $null`,
        `    if (Get-Command Get-NAVServerInstance -ErrorAction SilentlyContinue) {`,
        `      $inst = Get-NAVServerInstance | Select-Object -First 1`,
        `      if ($inst) { $si = $inst.ServerInstance }`,
        `    }`,
        `    if (-not $si -and $env:ServerInstance) { $si = $env:ServerInstance }`,
        `    if (-not $si -and $env:webserverinstance) { $si = $env:webserverinstance }`,
        `    if (-not $si) { $si = 'BC' }`,
        `    Write-Host "[MCP] Invoke-NAVCodeunit -ServerInstance $si -CodeunitId 130201 -CompanyName $companyName -Tenant $tenant"`,
        `    Invoke-NAVCodeunit -ServerInstance $si -Tenant $tenant -CompanyName $companyName -CodeunitId 130201 -ErrorAction Stop`,
        `    Write-Host '[MCP] Invoke-NAVCodeunit 130201 completed (check NST/event log for Snap / CLI Test Runner detail)'`,
        `    Write-Host 'Passed: 0'`,
        `    Write-Host '[MCP] Option B finished without JUnit — treat as inconclusive unless logs show results'; exit 5`,
        `  } catch {`,
        `    Write-Host "[MCP] Option B Invoke-NAVCodeunit 130201 failed: $($_.Exception.Message)"`,
        `  }`,
        `} else {`,
        `  Write-Host '[MCP] Invoke-NAVCodeunit not available (Prompt.ps1 / NAV Management module missing?).'`,
        `}`,
        `# Diagnostics — soft guidance (toolkit often already present on Cosmo)`,
        `Write-Host '[MCP] All in-container runners failed.'`,
        `if ($lastCsError) { Write-Host "[MCP] Last Client Services error: $lastCsError" }`,
        `Write-Host '[MCP] If Test Toolkit apps are missing, publish Test Runner + libraries first (bc_dev_publish_* / cosmo_deploy), then verify:'`,
        `Write-Host '  Get-NAVAppInfo -ServerInstance <si> -TenantDefaultCompany | Where-Object { $_.Name -match ''Test'' }'`,
        `Write-Host '  (Expect Test Runner, Tests-TestLibraries, Library Assert, etc.)'`,
        `if (Get-Command Get-NAVAppInfo -ErrorAction SilentlyContinue) {`,
        `  try {`,
        `    $si2 = $si; if (-not $si2) { $si2 = 'BC' }`,
        `    Get-NAVAppInfo -ServerInstance $si2 -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'Test' } | Select-Object -First 20 Name, Version | Format-Table -AutoSize | Out-String | Write-Host`,
        `  } catch { }`,
        `}`,
        `exit 3`,
    ];
    return lines.join("\n");
}
function extractJunitFromStdout(stdout) {
    const m = stdout.match(/\[MCP_JUNIT_BEGIN\]\r?\n([\s\S]*?)\r?\n\[MCP_JUNIT_END\]/);
    return m?.[1];
}
/** Shared OpenSSH client options (never includes privateKey material). */
export function sshClientOpts(keyPath, port) {
    return [
        "-i",
        keyPath,
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "BatchMode=yes",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "ConnectTimeout=8",
        "-p",
        port,
    ];
}
/** Shared OpenSSH scp options (scp takes the port as -P; never includes privateKey material). */
export function scpClientOpts(keyPath, port) {
    return [
        "-i",
        keyPath,
        "-P",
        port,
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "BatchMode=yes",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "ConnectTimeout=8",
    ];
}
/** Remote temp path for the uploaded run-tests.ps1 (Windows Cosmo host). */
export function remoteRunTestsPath(id) {
    const name = `origo-bc-run-tests-${id}.ps1`;
    return {
        winPath: `C:\\Windows\\Temp\\${name}`,
        // scp on OpenSSH for Windows accepts forward-slash destinations reliably
        scpPath: `C:/Windows/Temp/${name}`,
    };
}
function looksLikeMissingShell(shell, stdout, stderr, exitCode) {
    const blob = `${stdout}\n${stderr}`;
    if (exitCode === 127)
        return true;
    const re = new RegExp(`(?:${shell}.*(?:not (?:found|recognized)|No such file|CommandNotFoundException)|` +
        `'${shell}' is not recognized|The term '${shell}' is not recognized)`, "i");
    return re.test(blob);
}
async function runViaSsh(input, conn, ssh) {
    if (!ssh.ipAddress || !ssh.privateKey) {
        return {
            ok: false,
            mode: "blocked",
            exitCode: 1,
            durationMs: 0,
            ssh: { available: ssh.available, ipAddress: ssh.ipAddress, port: ssh.port, httpStatus: ssh.httpStatus },
            cosmoExecTestEndpoint: "none",
            error: "cosmo_ssh_info missing ipAddress and/or privateKey (required for SSH). Keys: " +
                ssh.rawKeys.join(", "),
            hint: SSH_UNAVAILABLE_HINT,
        };
    }
    const dir = mkdtempSync(join(tmpdir(), "origo-bc-run-tests-"));
    const keyPath = join(dir, "cosmo_ssh_key");
    const scriptPath = join(dir, "run-tests.ps1");
    const remoteId = randomBytes(8).toString("hex");
    const { winPath: remoteWinPath, scpPath: remoteScpPath } = remoteRunTestsPath(remoteId);
    // Windows paths embedded into the remote PS1 (single backslash for PowerShell)
    const remotePsWin = "C:\\Windows\\Temp\\origo-bc-pstest-" + remoteId + "-PsTestFunctions.ps1";
    const remoteCcWin = "C:\\Windows\\Temp\\origo-bc-pstest-" + remoteId + "-ClientContext.ps1";
    const remotePsScp = `C:/Windows/Temp/origo-bc-pstest-${remoteId}-PsTestFunctions.ps1`;
    const remoteCcScp = `C:/Windows/Temp/origo-bc-pstest-${remoteId}-ClientContext.ps1`;
    const helpers = resolvePsTestHelperPaths();
    const remoteScript = buildRemoteTestScript(input, conn, {
        remotePsTestFunctions: helpers.psTestFunctions ? remotePsWin : "",
        remoteClientContext: helpers.clientContext ? remoteCcWin : "",
    });
    writeFileSync(keyPath, ssh.privateKey.endsWith("\n") ? ssh.privateKey : ssh.privateKey + "\n", {
        encoding: "utf8",
        mode: 0o600,
    });
    try {
        chmodSync(keyPath, 0o600);
    }
    catch {
        /* windows */
    }
    writeFileSync(scriptPath, remoteScript, "utf8");
    const user = resolveSshUser(input);
    const port = ssh.port || "22";
    const timeoutMs = input.timeoutMs ?? 15 * 60 * 1000;
    const target = `${user}@${ssh.ipAddress}`;
    const commandPreview = `scp -i <key> -P ${port} run-tests.ps1[+pstest] ${target}:${remoteScpPath} && ` +
        `ssh -i <key> -p ${port} ${target} pwsh|powershell -NoProfile -File ${remoteWinPath}` +
        `  # extensionId=${input.extensionId ?? ""} in-container Client Services`;
    const sshOpts = sshClientOpts(keyPath, port);
    const scpOpts = scpClientOpts(keyPath, port);
    const wipeLocal = () => {
        try {
            rmSync(dir, { recursive: true, force: true });
        }
        catch {
            /* ignore — key material best-effort wipe */
        }
    };
    const scpTimeout = Math.min(timeoutMs, 60_000);
    const scpProc = await runProcess("scp", [...scpOpts, scriptPath, `${target}:${remoteScpPath}`], { timeoutMs: scpTimeout });
    if (scpProc.exitCode === 0 && helpers.psTestFunctions && helpers.clientContext) {
        const scpPs = await runProcess("scp", [...scpOpts, helpers.psTestFunctions, `${target}:${remotePsScp}`], { timeoutMs: scpTimeout });
        const scpCc = await runProcess("scp", [...scpOpts, helpers.clientContext, `${target}:${remoteCcScp}`], { timeoutMs: scpTimeout });
        if (scpPs.exitCode !== 0 || scpCc.exitCode !== 0) {
            // Non-fatal: remote script can Install-Module BcContainerHelper as Option A fallback
            scpProc.stderr +=
                `\n[MCP] pstest helper scp failed (ps=${scpPs.exitCode}, cc=${scpCc.exitCode}); remote will try Install-Module\n` +
                    truncate(scpPs.stderr + "\n" + scpCc.stderr, 2000);
        }
    }
    if (scpProc.exitCode !== 0) {
        wipeLocal();
        return {
            ok: false,
            mode: "ssh",
            exitCode: scpProc.exitCode,
            durationMs: scpProc.durationMs,
            ssh: {
                available: ssh.available,
                ipAddress: ssh.ipAddress,
                port,
                httpStatus: ssh.httpStatus,
            },
            cosmoExecTestEndpoint: "none",
            stdoutPreview: truncate(scpProc.stdout),
            stderrPreview: truncate(scpProc.stderr),
            commandPreview,
            error: "scp of run-tests.ps1 to Cosmo SSH host failed",
            hint: "Ensure OpenSSH scp works to the container (ip+privateKey), then retry. " +
                "Do not pipe scripts via pwsh -Command - over SSH on Cosmo Windows hosts.",
        };
    }
    const invokeRemote = (shell) => runProcess("ssh", [...sshOpts, target, shell, "-NoProfile", "-File", remoteWinPath], {
        timeoutMs,
    });
    let proc = await invokeRemote("pwsh");
    let shellUsed = "pwsh";
    if (looksLikeMissingShell("pwsh", proc.stdout, proc.stderr, proc.exitCode)) {
        proc = await invokeRemote("powershell.exe");
        shellUsed = "powershell.exe";
    }
    // Best-effort remote delete of uploaded script (never log key).
    const delPs = `Remove-Item -LiteralPath '${remoteWinPath.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue; ` +
        `Remove-Item -LiteralPath '${remotePsWin.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue; ` +
        `Remove-Item -LiteralPath '${remoteCcWin.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue`;
    try {
        await runProcess("ssh", [...sshOpts, target, "powershell.exe", "-NoProfile", "-Command", delPs], { timeoutMs: 15_000 });
    }
    catch {
        /* ignore */
    }
    wipeLocal();
    const junitXml = extractJunitFromStdout(proc.stdout);
    let passed;
    let failed;
    let skipped;
    let errors;
    let failures = [];
    if (junitXml) {
        const parsed = parseJunit(junitXml);
        passed = parsed.passed;
        failed = parsed.failed;
        skipped = parsed.skipped;
        errors = parsed.errors;
        failures = parsed.failures;
    }
    else {
        const parsed = parseConsoleSummary(proc.stdout + "\n" + proc.stderr);
        passed = parsed.passed;
        failed = parsed.failed;
        skipped = parsed.skipped;
        failures = parsed.failures;
    }
    const nothingRan = noTestsRan({ passed, failed, skipped, errors });
    return {
        ok: proc.exitCode === 0 && !nothingRan,
        mode: "ssh",
        exitCode: proc.exitCode,
        durationMs: proc.durationMs,
        passed,
        failed,
        skipped,
        errors,
        failures: failures.length ? failures : undefined,
        ssh: {
            available: true,
            ipAddress: ssh.ipAddress,
            port,
            httpStatus: ssh.httpStatus,
        },
        cosmoExecTestEndpoint: "none",
        stdoutPreview: truncate(proc.stdout),
        stderrPreview: truncate((shellUsed !== "pwsh" ? `[MCP] remote shell=${shellUsed}\n` : "") + proc.stderr),
        commandPreview,
        hint: nothingRan && proc.exitCode === 0
            ? NO_TESTS_RAN_HINT
            : proc.exitCode === 0
                ? undefined
                : "SSH ran in-container Client Services / PsTestFunctions (or Option B codeunit 130201) but tests did not all pass. " +
                    "Cosmo SSH is inside the BC container — not host BcContainerHelper. " +
                    "If pages 130455/130202 fail, check Test Toolkit via Get-NAVAppInfo; verify extensionId/companyName.",
    };
}
async function runHelperLocal(input, conn) {
    const containerName = input.containerName?.trim();
    if (!containerName) {
        return {
            ok: false,
            mode: "helper",
            exitCode: 1,
            durationMs: 0,
            cosmoExecTestEndpoint: "none",
            error: "mode=helper requires containerName (local docker BC container). For Cosmo containers use mode=ssh/auto with containerId.",
            hint: SSH_UNAVAILABLE_HINT,
        };
    }
    if (!conn.user || !conn.key) {
        return {
            ok: false,
            mode: "helper",
            exitCode: 1,
            durationMs: 0,
            error: "Connection needs on-prem user/key (NavUserPassword) for test credentials.",
        };
    }
    const dir = mkdtempSync(join(tmpdir(), "origo-bc-helper-tests-"));
    const scriptPath = join(dir, "run-tests.ps1");
    const junitPath = join(dir, "results.junit.xml");
    const company = input.companyName?.trim() || conn.companyName?.trim() || "CRONUS IS";
    const tenant = input.tenant?.trim() || conn.onPremTenant || "default";
    const script = [
        "$ErrorActionPreference = 'Stop'",
        "Import-Module BcContainerHelper -ErrorAction Stop",
        `$cred = New-Object pscredential('${escPs(conn.user)}', (ConvertTo-SecureString '${escPs(conn.key)}' -AsPlainText -Force))`,
        `$params = @{ containerName='${escPs(containerName)}'; culture='${resolveTestLanguage(input)}'; credential=$cred; tenant='${escPs(tenant)}'; companyName='${escPs(company)}'; testSuite='${escPs(input.testSuite || "DEFAULT")}'; detailed=$true; returnTrueIfAllPassed=$true; JUnitResultFileName='${escPs(junitPath)}' }`,
        input.extensionId ? `$params.extensionId = '${escPs(input.extensionId)}'` : "",
        input.testCodeunit ? `$params.testCodeunit = '${escPs(input.testCodeunit)}'` : "",
        input.testFunction ? `$params.testFunction = '${escPs(input.testFunction)}'` : "",
        `$cmd = if (Get-Command Invoke-NavContainerTests -ErrorAction SilentlyContinue) { 'Invoke-NavContainerTests' } else { 'Run-TestsInBcContainer' }`,
        `Write-Host "[MCP] helper $cmd"`,
        `$allPassed = & $cmd @params`,
        `if (-not $allPassed) { exit 2 }`,
        `exit 0`,
    ]
        .filter(Boolean)
        .join("\n");
    writeFileSync(scriptPath, script, "utf8");
    const pwsh = process.env.MCP_PWSH_PATH?.trim() || (process.platform === "win32" ? "pwsh.exe" : "pwsh");
    const timeoutMs = input.timeoutMs ?? 15 * 60 * 1000;
    const proc = await runProcess(pwsh, ["-NoProfile", "-File", scriptPath], { timeoutMs });
    let passed;
    let failed;
    let skipped;
    let errors;
    let failures;
    if (existsSync(junitPath)) {
        try {
            const parsed = parseJunit(readFileSync(junitPath, "utf8"));
            passed = parsed.passed;
            failed = parsed.failed;
            skipped = parsed.skipped;
            errors = parsed.errors;
            failures = parsed.failures;
        }
        catch {
            /* ignore */
        }
    }
    try {
        rmSync(dir, { recursive: true, force: true });
    }
    catch {
        /* ignore */
    }
    const nothingRan = noTestsRan({ passed, failed, skipped, errors });
    return {
        ok: proc.exitCode === 0 && !nothingRan,
        mode: "helper",
        exitCode: proc.exitCode,
        durationMs: proc.durationMs,
        passed,
        failed,
        skipped,
        errors,
        failures,
        cosmoExecTestEndpoint: "none",
        stdoutPreview: truncate(proc.stdout),
        stderrPreview: truncate(proc.stderr),
        commandPreview: `${pwsh} -File run-tests.ps1 # containerName=${containerName}`,
        hint: nothingRan && proc.exitCode === 0 ? NO_TESTS_RAN_HINT : undefined,
    };
}
// ── mode=local: native BC (no container) over Client Services ───────────────
const LOCAL_SETUP_HINT = "mode=local runs pwsh in the MCP host against the native BC web client's Client Services endpoint. Needs: " +
    "(1) pwsh 7.6+ on PATH or MCP_PWSH_PATH, " +
    "(2) the BC 'Test Assemblies' folder of the SAME BC version (Microsoft.Dynamics.Framework.UI.Client.dll + Newtonsoft.Json.dll) " +
    "readable by the MCP — connection testAssembliesPath or env MCP_BC_TEST_ASSEMBLIES_PATH, " +
    "(3) the web client reachable from the MCP — connection clientServicesUrl (e.g. http://host.docker.internal:8080/BC290/) " +
    "or derived from baseUrl host + first path segment on port MCP_BC_WEB_CLIENT_PORT (default 8080), " +
    "(4) NavUserPassword user/key on the connection, and Test Runner / Test Toolkit apps published in the tenant.";
/** Strip query, trailing '/' and a trailing '/cs' so the value is the web client base URL. */
export function normalizeWebClientBase(url) {
    const u = new URL(url.trim());
    let path = u.pathname.replace(/\/+$/, "");
    path = path.replace(/\/cs$/i, "");
    return `${u.protocol}//${u.host}${path}/`;
}
/**
 * Web client base URL for mode=local. Explicit input / connection clientServicesUrl wins.
 * Otherwise derived from an on-prem baseUrl whose first path segment is the server instance
 * (http://host.docker.internal:7048/BC290/api/… → http://host.docker.internal:8080/BC290/).
 * Cosmo bases (…/{id}rest, …/{id}dev) are never derived — they run tests over SSH.
 */
export function resolveLocalWebClientBase(input, conn) {
    const explicit = input.clientServicesUrl?.trim() || conn.clientServicesUrl?.trim();
    if (explicit)
        return normalizeWebClientBase(explicit);
    if (!conn.onPrem || !conn.baseUrl)
        return undefined;
    let u;
    try {
        u = new URL(conn.baseUrl);
    }
    catch {
        return undefined;
    }
    const instance = u.pathname.split("/").filter(Boolean)[0];
    if (!instance || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(instance) || /(rest|dev)$/i.test(instance))
        return undefined;
    const port = (process.env.MCP_BC_WEB_CLIENT_PORT || "8080").trim();
    return `${u.protocol}//${u.hostname}:${port}/${instance}/`;
}
/** Client Services URL the BC client library opens: <webBase>cs?tenant=…&company=…. */
export function localServiceUrl(webBase, tenant, company) {
    const q = [`tenant=${encodeURIComponent(tenant)}`];
    if (company)
        q.push(`company=${encodeURIComponent(company)}`);
    return `${webBase}cs?${q.join("&")}`;
}
export function resolveTestAssembliesPath(input, conn) {
    return (input.testAssembliesPath?.trim() ||
        conn.testAssembliesPath?.trim() ||
        process.env.MCP_BC_TEST_ASSEMBLIES_PATH?.trim() ||
        undefined);
}
/** True when mode=auto should run locally: on-prem connection, no Cosmo containerId / docker name, a web client URL. */
export function shouldRunLocal(input, conn) {
    if (input.containerId?.trim() || input.containerName?.trim())
        return false;
    if (!conn.onPrem)
        return false;
    return Boolean(resolveLocalWebClientBase(input, conn));
}
/**
 * Longest wait for one Client Services call (one codeunit): one minute less than the whole run, so the
 * session error is reported before the process is ended. Never below 10 minutes (the earlier fixed value).
 */
export function localInteractionTimeoutMs(timeoutMs) {
    const total = Number.isFinite(timeoutMs) ? Number(timeoutMs) : 15 * 60_000;
    return Math.max(10 * 60_000, Math.floor(total) - 60_000);
}
/**
 * pwsh script for mode=local. Credentials are NOT embedded: the script reads
 * MCP_BC_TEST_USER / MCP_BC_TEST_PASSWORD from its environment and clears the password variable.
 */
export function buildLocalTestScript(input, opts) {
    const suite = input.testSuite?.trim() || "DEFAULT";
    const codeunitFilter = clientServicesCodeunitFilter(input);
    const testRunnerCodeunitId = resolveTestRunnerCodeunitId(input);
    const requiredIsolation = input.requiredTestIsolation ?? "";
    // Linux pwsh reports IANA zone ids; UTC exists under both naming schemes.
    const timezone = opts.timezone || process.env.MCP_BC_TEST_TIMEZONE?.trim() || "UTC";
    const lines = [
        "$ErrorActionPreference = 'Continue'",
        "Write-Host '[MCP] bc_dev_run_tests local start (native BC, Client Services)'",
        `$serviceUrl = '${escPs(opts.serviceUrl)}'`,
        `$testAssemblies = '${escPs(opts.testAssembliesPath)}'`,
        `$psTestFunctions = '${escPs(opts.psTestFunctions)}'`,
        `$clientContextScript = '${escPs(opts.clientContext)}'`,
        `$junit = '${escPs(opts.junitPath)}'`,
        `$timezone = '${escPs(timezone)}'`,
        `$culture = '${resolveTestLanguage(input)}'`,
        "Write-Host \"[MCP] Test session language: $culture\"",
        `$testSuite = '${escPs(suite)}'`,
        `$extensionId = '${escPs(input.extensionId || "")}'`,
        `$testCodeunit = '${escPs(codeunitFilter.testCodeunit)}'`,
        `$testCodeunitRange = '${escPs(codeunitFilter.testCodeunitRange)}'`,
        `$testCodeunitOn130455 = '${escPs(codeunitFilter.testCodeunitOn130455)}'`,
        `$testFunction = '${escPs(input.testFunction || "")}'`,
        `$testRunnerCodeunitId = '${escPs(testRunnerCodeunitId)}'`,
        `$requiredTestIsolation = '${escPs(requiredIsolation)}'`,
        "$user = $env:MCP_BC_TEST_USER",
        "$passPlain = $env:MCP_BC_TEST_PASSWORD",
        "Remove-Item Env:MCP_BC_TEST_PASSWORD -ErrorAction SilentlyContinue",
        "if (-not $user -or -not $passPlain) { Write-Host '[MCP] NavUserPassword user/key missing on the connection.'; exit 4 }",
        "$cred = New-Object pscredential($user, (ConvertTo-SecureString $passPlain -AsPlainText -Force))",
        "$passPlain = $null",
        `$interactionTimeoutMs = ${localInteractionTimeoutMs(input.timeoutMs)}`,
        "$clientDll = Join-Path $testAssemblies 'Microsoft.Dynamics.Framework.UI.Client.dll'",
        'if (-not (Test-Path $clientDll)) { Write-Host "[MCP] Microsoft.Dynamics.Framework.UI.Client.dll not found in $testAssemblies"; exit 4 }',
        "$newton = Join-Path $testAssemblies 'Newtonsoft.Json.dll'",
        "if (-not (Test-Path $newton)) {",
        "  $alt = Get-ChildItem $testAssemblies -Recurse -Filter 'Newtonsoft.Json.dll' -ErrorAction SilentlyContinue | Select-Object -First 1",
        '  if ($alt) { $newton = $alt.FullName } else { Write-Host "[MCP] Newtonsoft.Json.dll not found in $testAssemblies"; exit 4 }',
        "}",
        "try {",
        "  . $psTestFunctions -newtonSoftDllPath $newton -clientDllPath $clientDll -clientContextScriptPath $clientContextScript",
        "} catch {",
        '  Write-Host "[MCP] Loading the BC client assemblies failed: $($_.Exception.Message)"',
        "  exit 4",
        "}",
        'Write-Host "[MCP] Client Services URL: $serviceUrl (PowerShell $($PSVersionTable.PSVersion))"',
        "$pagesToTry = @(130455, 130202, 130203, 130409)",
        "$firstError = ''",
        "foreach ($testPage in $pagesToTry) {",
        "  $clientContext = $null",
        "  try {",
        '    Write-Host "[MCP] New-ClientContext + Run-Tests testPage=$testPage"',
        "    $clientContext = New-ClientContext -serviceUrl $serviceUrl -auth 'NavUserPassword' -credential $cred -interactionTimeout ([timespan]::FromMilliseconds($interactionTimeoutMs)) -culture $culture -timezone $timezone",
        "    $rtParams = @{ clientContext = $clientContext; TestSuite = $testSuite; detailed = $true; testPage = $testPage; JUnitResultFileName = $junit }",
        "    if ($extensionId) { $rtParams.ExtensionId = $extensionId }",
        "    if ($testPage -eq 130455) {",
        "      if ($testCodeunitRange) { $rtParams.TestCodeunitRange = $testCodeunitRange }",
        "      if ($testCodeunitOn130455) { $rtParams.TestCodeunit = $testCodeunitOn130455 }",
        "      if ($testRunnerCodeunitId) { $rtParams.testRunnerCodeunitId = $testRunnerCodeunitId }",
        "      if ($requiredTestIsolation) { $rtParams.requiredTestIsolation = $requiredTestIsolation }",
        `      Write-Host "[MCP] Page 130455 filters TestCodeunitRange='$testCodeunitRange' TestCodeunit='$testCodeunitOn130455' TestRunner='$testRunnerCodeunitId' RequiredTestIsolation='$requiredTestIsolation'"`,
        "    } elseif ($testCodeunit) {",
        "      $rtParams.TestCodeunit = $testCodeunit",
        "    }",
        "    if ($testFunction) { $rtParams.TestFunction = $testFunction }",
        "    $allPassed = Run-Tests @rtParams",
        "    if ($allPassed -eq $false) { Write-Host '[MCP] Some tests failed'; exit 2 }",
        "    Write-Host '[MCP] Tests finished (local Client Services)'; exit 0",
        "  } catch {",
        "    $pageError = $_.Exception.Message",
        '    if (-not $firstError) { $firstError = "testPage ${testPage}: $pageError" }',
        '    Write-Host "[MCP] testPage $testPage failed: $pageError"',
        "    # A client session that timed out or broke is not a missing test page: another page cannot help and only hides this error.",
        "    if ($pageError -match 'ClientSession State is (TimedOut|InError)') {",
        '      Write-Host "[MCP] The test session stopped before the tests finished. First error: $firstError. Results so far are incomplete. One call to the server may take at most $([math]::Round($interactionTimeoutMs / 60000, 1)) minutes; a larger timeoutMs raises this. The test can still be running on the server."',
        "      exit 3",
        "    }",
        "  } finally {",
        "    if ($clientContext) { try { Remove-ClientContext -clientContext $clientContext } catch { } }",
        "  }",
        "}",
        'Write-Host "[MCP] All test pages failed. First Client Services error: $firstError"',
        "exit 3",
    ];
    return lines.join("\n");
}
function localBlocked(error, local) {
    return {
        ok: false,
        mode: "blocked",
        exitCode: 1,
        durationMs: 0,
        cosmoExecTestEndpoint: "none",
        error,
        hint: LOCAL_SETUP_HINT,
        ...(local ? { local } : {}),
    };
}
/** Never let a credential reach a preview, even if a library echoes it. */
export function redactSecrets(text, secrets) {
    let out = text;
    for (const s of secrets) {
        if (s && s.length >= 3)
            out = out.split(s).join("***");
    }
    return out;
}
async function runLocalClientServices(input, conn) {
    const webBase = resolveLocalWebClientBase(input, conn);
    if (!webBase) {
        return localBlocked("mode=local needs a web client URL: set clientServicesUrl on the connection (or tool input), " +
            "or an on-prem baseUrl whose first path segment is the server instance.");
    }
    const company = input.companyName?.trim() || conn.companyName?.trim() || "";
    const tenant = input.tenant?.trim() || conn.onPremTenant || "default";
    const serviceUrl = localServiceUrl(webBase, tenant, company);
    const testAssembliesPath = resolveTestAssembliesPath(input, conn);
    const local = { clientServicesUrl: webBase, serviceUrl, testAssembliesPath };
    if (!conn.user || !conn.key) {
        return localBlocked("Connection needs on-prem user/key (NavUserPassword) for test credentials.", local);
    }
    if (!testAssembliesPath) {
        return localBlocked("mode=local needs the BC 'Test Assemblies' folder: connection testAssembliesPath, tool input testAssembliesPath " +
            "or env MCP_BC_TEST_ASSEMBLIES_PATH.", local);
    }
    if (!existsSync(join(testAssembliesPath, "Microsoft.Dynamics.Framework.UI.Client.dll"))) {
        return localBlocked(`Microsoft.Dynamics.Framework.UI.Client.dll not found in ${testAssembliesPath} (as seen by the MCP process).`, local);
    }
    if (clientServicesCodeunitFilter(input).excludeNeedsExtensionRange) {
        return localBlocked("mode=local cannot read the extension's id ranges: pass testCodeunitRange (e.g. 96900..96999) together with excludeCodeunits.", local);
    }
    const helpers = resolvePsTestHelperPaths();
    if (!helpers.psTestFunctions || !helpers.clientContext) {
        return localBlocked("Bundled PsTestFunctions.ps1 / ClientContext.ps1 not found next to the MCP build (dist/bc/pstest).", local);
    }
    const dir = mkdtempSync(join(tmpdir(), "origo-bc-local-tests-"));
    const scriptPath = join(dir, "run-tests.ps1");
    const junitPath = join(dir, "results.junit.xml");
    writeFileSync(scriptPath, buildLocalTestScript(input, {
        serviceUrl,
        testAssembliesPath,
        psTestFunctions: helpers.psTestFunctions,
        clientContext: helpers.clientContext,
        junitPath,
    }), "utf8");
    const pwsh = process.env.MCP_PWSH_PATH?.trim() || (process.platform === "win32" ? "pwsh.exe" : "pwsh");
    const timeoutMs = input.timeoutMs ?? 15 * 60 * 1000;
    // The wait is not part of timeoutMs: a run gets its full time once it starts.
    const slot = await acquireTestSlot();
    let proc;
    try {
        proc = await runProcess(pwsh, ["-NoProfile", "-NonInteractive", "-File", scriptPath], {
            timeoutMs,
            env: { MCP_BC_TEST_USER: conn.user, MCP_BC_TEST_PASSWORD: conn.key },
        });
    }
    finally {
        slot.release();
    }
    let junitXml;
    if (existsSync(junitPath)) {
        try {
            junitXml = readFileSync(junitPath, "utf8");
        }
        catch {
            /* ignore */
        }
    }
    try {
        rmSync(dir, { recursive: true, force: true });
    }
    catch {
        /* ignore */
    }
    let passed;
    let failed;
    let skipped;
    let errors;
    let failures = [];
    if (junitXml) {
        ({ passed, failed, skipped, errors, failures } = parseJunit(junitXml));
    }
    else {
        const parsed = parseConsoleSummary(proc.stdout + "\n" + proc.stderr);
        ({ passed, failed, skipped } = parsed);
        failures = parsed.failures;
    }
    const secrets = [conn.key];
    const missingPwsh = proc.exitCode !== 0 && !proc.stdout.trim() && /ENOENT|not found|not recognized/i.test(proc.stderr);
    const nothingRan = noTestsRan({ passed, failed, skipped, errors });
    return {
        ok: proc.exitCode === 0 && !nothingRan,
        mode: "local",
        exitCode: proc.exitCode,
        durationMs: proc.durationMs,
        waitedForSlotMs: slot.waitedMs >= 1000 ? slot.waitedMs : undefined,
        startedWithoutSlot: slot.waitedMs >= 1000 && !slot.held ? true : undefined,
        passed,
        failed,
        skipped,
        errors,
        failures: failures.length ? failures : undefined,
        cosmoExecTestEndpoint: "none",
        local,
        stdoutPreview: truncate(redactSecrets(proc.stdout, secrets)),
        stderrPreview: truncate(redactSecrets(proc.stderr, secrets)),
        commandPreview: `${pwsh} -NoProfile -NonInteractive -File run-tests.ps1 # local Client Services ${serviceUrl}`,
        error: missingPwsh ? `PowerShell (${pwsh}) could not be started in the MCP host.` : undefined,
        hint: nothingRan && proc.exitCode === 0
            ? NO_TESTS_RAN_HINT
            : proc.exitCode === 0
                ? undefined
                : missingPwsh
                    ? LOCAL_SETUP_HINT
                    : "Local Client Services run did not pass. Exit 2 = tests failed; 3 = every test page failed (check the web client URL, " +
                        "tenant/company and that the Test Runner app is published); 4 = setup (credentials, Test Assemblies, assembly load).",
    };
}
function sshNotReadyResult(ssh) {
    return {
        ok: false,
        mode: "ssh",
        exitCode: 255,
        durationMs: 0,
        ssh: {
            available: ssh.available,
            ipAddress: ssh.ipAddress,
            port: ssh.port || "22",
            httpStatus: ssh.httpStatus,
        },
        cosmoExecTestEndpoint: "none",
        error: "Cosmo SSH endpoint did not accept TCP connections within the retry window",
        hint: "The container may still be starting. Keep sshEnabled=true and retry bc_dev_run_tests; " +
            "if this persists, Stop then Start the container and re-check cosmo_ssh_info.",
    };
}
function sshBlockedResult(ssh) {
    return {
        ok: false,
        mode: "blocked",
        exitCode: 1,
        durationMs: 0,
        ssh: {
            available: ssh.available,
            ipAddress: ssh.ipAddress,
            port: ssh.port,
            httpStatus: ssh.httpStatus,
        },
        cosmoExecTestEndpoint: "none",
        error: "Cosmo SSH unusable — ipAddress and privateKey required (available flag ignored). " +
            `available=${ssh.available}; hasIp=${Boolean(ssh.ipAddress)}; hasKey=${Boolean(ssh.privateKey)}.`,
        hint: SSH_UNAVAILABLE_HINT,
    };
}
export async function runBcTests(input, conn) {
    const mode = input.mode || "auto";
    // Reject bad filters before touching SSH.
    try {
        clientServicesCodeunitFilter(input);
        resolveTestRunnerCodeunitId(input);
    }
    catch (err) {
        return {
            ok: false,
            mode: "blocked",
            exitCode: 1,
            durationMs: 0,
            cosmoExecTestEndpoint: "none",
            error: err instanceof Error ? err.message : String(err),
        };
    }
    if (mode === "helper") {
        return runHelperLocal(input, conn);
    }
    if (mode === "local" || (mode === "auto" && shouldRunLocal(input, conn))) {
        return runLocalClientServices(input, conn);
    }
    const containerId = input.containerId?.trim();
    if (!containerId) {
        return {
            ok: false,
            mode: "blocked",
            exitCode: 1,
            durationMs: 0,
            cosmoExecTestEndpoint: "none",
            error: "containerId is required for Cosmo SSH test runs (mode=auto|ssh). For a local docker container use mode=helper + containerName; " +
                "for a native (non-container) BC use mode=local with clientServicesUrl + testAssembliesPath on the connection.",
            hint: SSH_UNAVAILABLE_HINT,
        };
    }
    // Make SSH usable first: the endpoint can drop out while the container runs, and enabling it
    // takes a minute or two to come back.
    let sshEnsure;
    if (input.ensureSsh !== false) {
        const first = await fetchCosmoSshInfo(containerId).catch(() => undefined);
        if (!first || first.httpStatus >= 400 || !sshUsable(first) || !(await canConnectToSsh(first))) {
            const ensured = await ensureCosmoSsh(containerId, {
                waitSeconds: input.sshWaitSeconds,
                allowRestart: input.allowRestart,
            });
            sshEnsure = ensured.result;
            if (!ensured.result.ready) {
                return {
                    ok: false,
                    mode: "blocked",
                    exitCode: 1,
                    durationMs: ensured.result.elapsedMs,
                    cosmoExecTestEndpoint: "none",
                    ssh: {
                        available: ensured.result.available ?? false,
                        ipAddress: ensured.result.ipAddress,
                        port: ensured.result.port,
                    },
                    error: ensured.result.error ?? "Cosmo SSH is not usable.",
                    hint: ensured.result.hint ?? SSH_UNAVAILABLE_HINT,
                    sshEnsure,
                };
            }
        }
    }
    const withEnsure = (r) => (sshEnsure ? { ...r, sshEnsure } : r);
    // Retry SSH connect briefly — container may still be Starting after Stop→Start.
    const attempts = Math.max(1, Number(process.env.BC_DEV_SSH_RETRIES || 4));
    const delayMs = Math.max(0, Number(process.env.BC_DEV_SSH_RETRY_MS || 8000));
    let last;
    for (let i = 0; i < attempts; i++) {
        let ssh;
        try {
            ssh = await fetchCosmoSshInfo(containerId);
        }
        catch (err) {
            if (i === attempts - 1) {
                return {
                    ok: false,
                    mode: "blocked",
                    exitCode: 1,
                    durationMs: 0,
                    cosmoExecTestEndpoint: "none",
                    error: `cosmo_ssh_info failed: ${err instanceof Error ? err.message : String(err)}`,
                    hint: SSH_UNAVAILABLE_HINT,
                };
            }
            await wait(delayMs);
            continue;
        }
        if (ssh.httpStatus >= 400) {
            if (i === attempts - 1)
                return sshBlockedResult(ssh);
            await wait(delayMs);
            continue;
        }
        if (!sshUsable(ssh)) {
            if (i === attempts - 1)
                return sshBlockedResult(ssh);
            await wait(delayMs);
            continue;
        }
        if (!(await canConnectToSsh(ssh))) {
            last = sshNotReadyResult(ssh);
            if (i === attempts - 1)
                return last;
            await wait(delayMs);
            continue;
        }
        last = withEnsure(await runViaSsh(input, conn, ssh));
        if (last.ok)
            return last;
        const connectFail = /Connection refused|Connection timed out|No route to host|Connection reset|Permission denied|timed out after/i.test(`${last.stderrPreview || ""}
${last.stdoutPreview || ""}
${last.error || ""}`);
        if (!connectFail || i === attempts - 1)
            return last;
        await wait(delayMs);
    }
    return last;
}
//# sourceMappingURL=runTests.js.map