import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import type { ResolvedSandboxConfig, SandboxExecutionCall, ToolSandbox } from "../types.js"
import { fail } from "../errors.js"

function executeInProcess(call: SandboxExecutionCall) {
  return call.tool.execute(call.args, call.ctx)
}

function runExecFile(command: string, args: string[], signal: AbortSignal, cwd?: string) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(command, args, { signal, cwd, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout, stderr }))
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

function resolveDenoBinary() {
  const candidates = [process.env.DENO_BIN, "/opt/homebrew/bin/deno", "deno"].filter(Boolean) as string[]
  return candidates.find((candidate) => candidate === "deno" || existsSync(candidate)) ?? "deno"
}

function permissionFlags(config: Extract<ResolvedSandboxConfig, { kind: "deno" }>) {
  const permissions = config.deno.permissions
  return [
    permissions.read ? "--allow-read" : "--deny-read",
    permissions.write ? "--allow-write" : "--deny-write",
    permissions.net ? "--allow-net" : "--deny-net",
    permissions.env ? "--allow-env" : "--deny-env",
    permissions.run ? "--allow-run" : "--deny-run",
  ]
}

const sandboxRunner = `
import path from "node:path";

const [toolName, argsJson, ctxJson] = Deno.args;
const args = JSON.parse(argsJson);
const ctx = JSON.parse(ctxJson);
const allowedRoots = ctx.allowedRoots.map((root) => path.resolve(root));
const decoder = new TextDecoder();
const exists = async (target) => {
  try {
    await Deno.lstat(target);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
};
const resolveWithExistingAncestor = async (target) => {
  const parts = [];
  let current = path.resolve(target);
  while (!(await exists(current))) {
    const parent = path.dirname(current);
    if (parent === current) break;
    parts.unshift(path.basename(current));
    current = parent;
  }
  const base = await Deno.realPath(current);
  return path.join(base, ...parts);
};
const resolveInsideRoots = async (inputPath, mode) => {
  const baseDirectory = path.resolve(ctx.sandboxWorkingDirectory ?? ctx.workingDirectory);
  const candidate = path.resolve(baseDirectory, inputPath);
  const target =
    mode === "read"
      ? await Deno.realPath(candidate)
      : await resolveWithExistingAncestor(candidate);
  if (!allowedRoots.some((root) => target === root || target.startsWith(root + path.sep))) {
    throw new Error(\`Path outside allowedRoots: \${target}\`);
  }
  return target;
};

const isWithinRoots = (target) =>
  allowedRoots.some((root) => target === root || target.startsWith(root + path.sep));

const runGit = async (gitArgs, cwd) => {
  const result = await new Deno.Command("git", {
    args: gitArgs,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stdout = decoder.decode(result.stdout);
  const stderr = decoder.decode(result.stderr);
  if (!result.success) {
    const detail = stderr.trim() || stdout.trim() || \`git \${gitArgs.join(" ")} failed\`;
    throw new Error(detail);
  }
  return { stdout, stderr };
};

const resolveRepository = async () => {
  try {
    const { stdout } = await runGit(["rev-parse", "--show-toplevel"], path.resolve(ctx.workingDirectory));
    const root = await Deno.realPath(stdout.trim());
    if (!isWithinRoots(root)) {
      throw new Error(\`Git repository outside allowedRoots: \${root}\`);
    }
    return root;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.toLowerCase().includes("not a git repository")) {
      throw new Error("Working directory is not inside a git repository");
    }
    throw error;
  }
};

const currentHead = async (root) => {
  const [{ stdout: branch }, { stdout: head }] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"], root),
    runGit(["rev-parse", "HEAD"], root),
  ]);
  return {
    branch: branch.trim(),
    head: head.trim(),
  };
};

const parseBranchLine = (line) => {
  const normalized = line.replace(/^##\\s+/, "").trim();
  const trackingMatch = normalized.match(/^(?<branch>.+?)\\.\\.\\.(?<upstream>[^\\s]+)(?: \\[(?<tracking>[^\\]]+)\\])?$/);
  if (trackingMatch?.groups) {
    const tracking = trackingMatch.groups.tracking ?? "";
    const aheadMatch = tracking.match(/ahead (\\d+)/);
    const behindMatch = tracking.match(/behind (\\d+)/);
    return {
      branch: trackingMatch.groups.branch,
      upstream: trackingMatch.groups.upstream,
      ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
      behind: behindMatch ? Number(behindMatch[1]) : 0,
      detached: false,
    };
  }

  if (normalized === "HEAD (no branch)") {
    return { branch: null, upstream: null, ahead: 0, behind: 0, detached: true };
  }

  const noCommitsMatch = normalized.match(/^No commits yet on (.+)$/);
  if (noCommitsMatch) {
    return { branch: noCommitsMatch[1], upstream: null, ahead: 0, behind: 0, detached: false };
  }

  return { branch: normalized || null, upstream: null, ahead: 0, behind: 0, detached: false };
};

const parseStatusEntries = (lines) =>
  lines
    .filter(Boolean)
    .map((line) => {
      const indexStatus = line[0] ?? " ";
      const workingTreeStatus = line[1] ?? " ";
      const payload = line.slice(3);
      const rename = payload.match(/^(.*) -> (.*)$/);
      return {
        indexStatus,
        workingTreeStatus,
        path: rename ? rename[2] : payload,
        originalPath: rename ? rename[1] : undefined,
      };
    });

let result;
if (toolName === "fs.read") {
  const file = await resolveInsideRoots(args.path, "read");
  result = { path: file, content: await Deno.readTextFile(file) };
} else if (toolName === "fs.write") {
  const file = await resolveInsideRoots(args.path, "write");
  await Deno.mkdir(path.dirname(file), { recursive: true });
  await Deno.writeTextFile(file, args.content);
  result = { path: file, bytes: new TextEncoder().encode(args.content).byteLength };
} else if (toolName === "git.status") {
  const root = await resolveRepository();
  const { stdout } = await runGit(["status", "--short", "--branch", "--untracked-files=all"], root);
  const lines = stdout.trimEnd().split("\\n").filter(Boolean);
  const hasBranchLine = lines[0]?.startsWith("## ") ?? false;
  const branch = hasBranchLine ? parseBranchLine(lines[0]) : parseBranchLine("## HEAD (no branch)");
  const entries = parseStatusEntries(hasBranchLine ? lines.slice(1) : lines);
  result = {
    root,
    branch: branch.branch,
    upstream: branch.upstream,
    ahead: branch.ahead,
    behind: branch.behind,
    detached: branch.detached,
    clean: entries.length === 0,
    entries,
    raw: stdout.trimEnd(),
  };
} else if (toolName === "git.diff") {
  const root = await resolveRepository();
  const command = ["diff", "--no-ext-diff", "--no-color"];
  if (args?.cached) command.push("--cached");
  const { stdout } = await runGit(command, root);
  const diff = stdout.trimEnd();
  result = {
    root,
    cached: Boolean(args?.cached),
    empty: diff.length === 0,
    diff,
  };
} else if (toolName === "git.branch") {
  const root = await resolveRepository();
  await runGit(["check-ref-format", "--branch", args.name], root);
  const command = args.checkout === false ? ["branch", args.name] : ["switch", "--create", args.name];
  if (args.startPoint) command.push(args.startPoint);
  const { stdout } = await runGit(command, root);
  const head = await currentHead(root);
  result = {
    root,
    name: args.name,
    startPoint: args.startPoint ?? null,
    checkedOut: args.checkout !== false,
    currentBranch: head.branch,
    head: head.head,
    raw: stdout.trimEnd(),
  };
} else if (toolName === "git.commit") {
  const root = await resolveRepository();
  const command = ["commit", "--message", args.message, "--no-gpg-sign"];
  if (args?.all) command.push("--all");
  const { stdout } = await runGit(command, root);
  const head = await currentHead(root);
  result = {
    root,
    message: args.message,
    all: Boolean(args?.all),
    branch: head.branch,
    head: head.head,
    raw: stdout.trimEnd(),
  };
} else {
  throw new Error(\`Unsupported tool in deno sandbox: \${toolName}\`);
}
console.log(JSON.stringify(result));
`

async function executeInDeno(call: SandboxExecutionCall, config: Extract<ResolvedSandboxConfig, { kind: "deno" }>) {
  const supported =
    call.tool.name === "fs.read" ||
    call.tool.name === "fs.write" ||
    call.tool.name === "git.status" ||
    call.tool.name === "git.diff" ||
    call.tool.name === "git.branch" ||
    call.tool.name === "git.commit"
  if (!supported) {
    fail("tool.not_allowed", `Tool ${call.tool.name} is not supported by the Deno sandbox`, "tool", false, {
      tool: call.tool.name,
      sandbox: "deno",
    })
  }

  if (call.tool.name.startsWith("git.") && !config.deno.permissions.run) {
    fail("tool.not_allowed", `Tool ${call.tool.name} requires Deno sandbox run permission`, "tool", false, {
      tool: call.tool.name,
      sandbox: "deno",
      requiredPermission: "run",
    })
  }

  const deno = resolveDenoBinary()
  const sandboxDir = await mkdtemp(path.join(os.tmpdir(), "belay-deno-sandbox-"))
  const runnerPath = path.join(sandboxDir, "runner.ts")
  try {
    await writeFile(runnerPath, sandboxRunner, "utf8")
    const args = [
      "run",
      "--node-modules-dir=auto",
      ...permissionFlags(config),
      runnerPath,
      call.tool.name,
      JSON.stringify(call.args ?? null),
      JSON.stringify({
        runId: call.ctx.runId,
        workingDirectory: call.ctx.workingDirectory,
        sandboxWorkingDirectory: call.ctx.sandboxWorkingDirectory,
        allowedRoots: call.ctx.allowedRoots,
        toolCallId: call.toolCallId,
      }),
    ]
    const { stdout } = await runExecFile(deno, args, call.ctx.abortSignal, config.deno.cwd)
    return JSON.parse(stdout.trim() || "null") as unknown
  } catch (error) {
    const detail =
      (error as { stderr?: string; stdout?: string } | undefined)?.stderr ??
      (error as { stdout?: string } | undefined)?.stdout ??
      (error instanceof Error ? error.message : String(error))
    fail("tool.execution_failed", detail.trim() || `Deno sandbox execution failed for ${call.tool.name}`, "tool", false, {
      tool: call.tool.name,
      sandbox: "deno",
    })
  } finally {
    await rm(sandboxDir, { recursive: true, force: true })
  }
}

export function createHostSandbox(config: Extract<ResolvedSandboxConfig, { kind: "host" }>): ToolSandbox {
  return {
    kind: "host",
    config,
    execute: executeInProcess,
  }
}

export function createDenoSandbox(config: Extract<ResolvedSandboxConfig, { kind: "deno" }>): ToolSandbox {
  return {
    kind: "deno",
    config,
    execute: (call) => executeInDeno(call, config),
  }
}
