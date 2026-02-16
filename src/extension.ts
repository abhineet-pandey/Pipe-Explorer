/**
 * Developed by Abhineet Pandey
 * Email: abhineet.pandey89@gmail.com
 * GitHub: abhineet-pandey
 */
import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { ExportedPipeBundle, ExportedPipeConfig, PipeConfig, PipeType } from "./model/types";
import { getProvider } from "./providers";
import { PipeStore } from "./store";
import { PipeTreeDataProvider, PipeTreeItem } from "./tree";

const terminals = new Map<string, vscode.Terminal>();
const tunnelTerminals = new Map<string, vscode.Terminal>();
type ManagedTerminalKind = "main" | "tunnel";

const DEFAULTS = {
  slurmPartition: "gpu",
  slurmGpus: 1,
  slurmTime: "02:00:00",
  jupyterPort: 8888
};

export function activate(context: vscode.ExtensionContext) {
  const store = new PipeStore(context);
  const treeProvider = new PipeTreeDataProvider();
  const output = vscode.window.createOutputChannel("Pipe Explorer");

  const refresh = () => {
    treeProvider.setPipes(store.getAll());
  };

  const registerCommand = (commandId: string, handler: (item?: PipeTreeItem) => Promise<void>) => {
    context.subscriptions.push(
      vscode.commands.registerCommand(commandId, async (item?: PipeTreeItem) => {
        try {
          await handler(item);
        } catch (error) {
          handleError(output, commandId, error);
        }
      })
    );
  };

  refresh();
  context.subscriptions.push(output);
  context.subscriptions.push(vscode.window.registerTreeDataProvider("pipeManager.pipes", treeProvider));
  context.subscriptions.push(
    vscode.window.onDidCloseTerminal(async (terminal) => {
      try {
        const closed = removeTerminalReference(terminal);
        if (!closed) {
          return;
        }

        const pipe = store.getAll().find((p) => p.id === closed.pipeId);
        if (!pipe) {
          return;
        }

        const exitCode = terminal.exitStatus?.code;
        const failedProcess = typeof exitCode === "number" && exitCode !== 0;
        const shouldMarkError = failedProcess && pipe.status !== "idle";

        if (shouldMarkError) {
          await store.upsert({ ...pipe, status: "error" });
          const source = closed.kind === "tunnel" ? "tunnel" : "pipe";
          output.appendLine(`[${new Date().toISOString()}] ${pipe.name} ${source} exited with code ${exitCode}`);
          refresh();
          return;
        }

        if (!terminals.has(closed.pipeId) && !tunnelTerminals.has(closed.pipeId) && pipe.status === "running") {
          await store.upsert({ ...pipe, status: "idle" });
          refresh();
        }
      } catch (error) {
        handleError(output, "terminal-close-handler", error);
      }
    })
  );

  registerCommand("pipeManager.refresh", async () => {
    refresh();
  });

  registerCommand("pipeManager.addPipe", async () => {
    const pipe = await promptForPipe();
    if (!pipe) {
      return;
    }
    await store.upsert(pipe);
    refresh();
  });

  registerCommand("pipeManager.setPipeSecret", async (item?: PipeTreeItem) => {
    const selected = await resolvePipeSelection(store.getAll(), item);
    if (!selected) {
      return;
    }

    const secretValue = await vscode.window.showInputBox({
      title: `Secret for ${selected.name}`,
      prompt: "Optional secret value exposed as PIPE_MANAGER_SECRET when starting this pipe",
      password: true,
      ignoreFocusOut: true,
      value: ""
    });

    if (secretValue === undefined) {
      return;
    }

    const secretStorageKey = selected.secretKey || `pipeManager.secret.${selected.id}`;
    if (secretValue.trim().length === 0) {
      await context.secrets.delete(secretStorageKey);
      await store.upsert({ ...selected, secretKey: undefined });
      vscode.window.showInformationMessage(`Secret cleared for ${selected.name}.`);
    } else {
      await context.secrets.store(secretStorageKey, secretValue);
      await store.upsert({ ...selected, secretKey: secretStorageKey });
      vscode.window.showInformationMessage(`Secret saved for ${selected.name}.`);
    }

    refresh();
  });

  registerCommand("pipeManager.exportPipes", async () => {
    const pipes = store.getAll();
    const payload: ExportedPipeBundle = {
      version: 1,
      pipes: pipes.map((p) => toExportConfig(p))
    };

    const uri = await vscode.window.showSaveDialog({
      title: "Export Pipe Explorer config",
      saveLabel: "Export",
      filters: { JSON: ["json"] },
      defaultUri: vscode.Uri.file("pipe-explorer.export.json")
    });

    if (!uri) {
      return;
    }

    await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(payload, null, 2), "utf8"));
    vscode.window.showInformationMessage(`Exported ${payload.pipes.length} pipe(s).`);
  });

  registerCommand("pipeManager.importPipes", async () => {
    const picked = await vscode.window.showOpenDialog({
      title: "Import Pipe Explorer config",
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { JSON: ["json"] }
    });

    if (!picked || picked.length === 0) {
      return;
    }

    const raw = await vscode.workspace.fs.readFile(picked[0]);
    const parsed = parseExportBundle(Buffer.from(raw).toString("utf8"));

    const existing = store.getAll();
    const merged = [...existing];
    for (const entry of parsed.pipes) {
      const normalized = fromExportConfig(entry);
      const idx = merged.findIndex((p) => p.id === normalized.id);
      if (idx >= 0) {
        merged[idx] = { ...merged[idx], ...normalized, status: "idle" };
      } else {
        merged.push(normalized);
      }
    }

    await store.saveAll(merged);
    refresh();
    vscode.window.showInformationMessage(`Imported ${parsed.pipes.length} pipe(s).`);
  });

  registerCommand("pipeManager.removePipe", async (item?: PipeTreeItem) => {
    const selected = await resolvePipeSelection(store.getAll(), item);
    if (!selected) {
      return;
    }

    await closePipe(store, selected);

    if (selected.secretKey) {
      await context.secrets.delete(selected.secretKey);
    }

    await store.remove(selected.id);
    refresh();
  });

  registerCommand("pipeManager.startPipe", async (item?: PipeTreeItem) => {
    const selected = await resolvePipeSelection(store.getAll(), item);
    if (!selected) {
      return;
    }

    let pipeToStart = selected;
    if (selected.type === "slurm-jupyter" && selected.autoTunnel && selected.sshHost) {
      pipeToStart = await ensureAvailableTunnelPort(store, selected);
    }

    const provider = getProvider(pipeToStart.type);
    const runtimePipe = await withResolvedSecretValue(context, pipeToStart);
    const cmd = provider.buildStartCommand(runtimePipe);

    const existing = terminals.get(pipeToStart.id);
    if (existing) {
      existing.show(true);
    } else {
      const terminal = vscode.window.createTerminal(`Pipe: ${pipeToStart.name}`);
      terminals.set(pipeToStart.id, terminal);
      terminal.show(true);
      terminal.sendText(cmd, true);
    }

    const tunnelCommand = provider.buildTunnelCommand?.(pipeToStart);
    if (tunnelCommand) {
      const existingTunnel = tunnelTerminals.get(pipeToStart.id);
      if (existingTunnel) {
        existingTunnel.show(true);
      } else {
        const tunnelTerminal = vscode.window.createTerminal(`Pipe Tunnel: ${pipeToStart.name}`);
        tunnelTerminals.set(pipeToStart.id, tunnelTerminal);
        tunnelTerminal.show(true);
        tunnelTerminal.sendText(tunnelCommand, true);
      }
    }

    await store.upsert({ ...pipeToStart, status: "running" });
    refresh();
  });

  registerCommand("pipeManager.closePipe", async (item?: PipeTreeItem) => {
    const selected = await resolvePipeSelection(store.getAll(), item);
    if (!selected) {
      return;
    }
    await closePipe(store, selected);
    refresh();
  });

  registerCommand("pipeManager.stopPipe", async (item?: PipeTreeItem) => {
    const selected = await resolvePipeSelection(store.getAll(), item);
    if (!selected) {
      return;
    }
    await closePipe(store, selected);
    refresh();
  });
}

export function deactivate() {
  terminals.forEach((terminal) => terminal.dispose());
  terminals.clear();
  tunnelTerminals.forEach((terminal) => terminal.dispose());
  tunnelTerminals.clear();
}

function handleError(output: vscode.OutputChannel, commandId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  output.appendLine(`[${new Date().toISOString()}] ${commandId} failed: ${message}`);
  if (error instanceof Error && error.stack) {
    output.appendLine(error.stack);
  }
  vscode.window.showErrorMessage(`Pipe Explorer: ${message}`);
}

function removeTerminalReference(terminal: vscode.Terminal): { pipeId: string; kind: ManagedTerminalKind } | undefined {
  for (const [id, instance] of terminals.entries()) {
    if (instance === terminal) {
      terminals.delete(id);
      return { pipeId: id, kind: "main" };
    }
  }

  for (const [id, instance] of tunnelTerminals.entries()) {
    if (instance === terminal) {
      tunnelTerminals.delete(id);
      return { pipeId: id, kind: "tunnel" };
    }
  }

  return undefined;
}

async function closePipe(store: PipeStore, selected: PipeConfig): Promise<void> {
  const terminal = terminals.get(selected.id);
  if (terminal) {
    terminal.dispose();
    terminals.delete(selected.id);
  }

  const tunnelTerminal = tunnelTerminals.get(selected.id);
  if (tunnelTerminal) {
    tunnelTerminal.dispose();
    tunnelTerminals.delete(selected.id);
  }

  await store.upsert({ ...selected, status: "idle" });
}

async function withResolvedSecretValue(context: vscode.ExtensionContext, pipe: PipeConfig): Promise<PipeConfig> {
  if (!pipe.secretKey) {
    return pipe;
  }

  const secretValue = await context.secrets.get(pipe.secretKey);
  if (!secretValue) {
    return { ...pipe, secretKey: undefined };
  }

  return { ...pipe, secretKey: secretValue };
}

function toExportConfig(pipe: PipeConfig): ExportedPipeConfig {
  return {
    id: pipe.id,
    name: pipe.name,
    type: pipe.type,
    sshHost: pipe.sshHost,
    workdir: pipe.workdir,
    command: pipe.command,
    slurmPartition: pipe.slurmPartition,
    slurmGpus: pipe.slurmGpus,
    slurmTime: pipe.slurmTime,
    slurmNodeHost: pipe.slurmNodeHost,
    jupyterPort: pipe.jupyterPort,
    jupyterLocalPort: pipe.jupyterLocalPort,
    autoTunnel: pipe.autoTunnel,
    env: pipe.env
  };
}

function fromExportConfig(exported: ExportedPipeConfig): PipeConfig {
  return {
    id: typeof exported.id === "string" && exported.id.trim().length > 0 ? exported.id : createId(exported.name || "pipe"),
    name: typeof exported.name === "string" && exported.name.trim().length > 0 ? exported.name : "unnamed-pipe",
    type: exported.type,
    sshHost: sanitizeOptionalString(exported.sshHost),
    workdir: sanitizeOptionalString(exported.workdir) || "~",
    command: sanitizeOptionalString(exported.command),
    slurmPartition: sanitizeOptionalString(exported.slurmPartition),
    slurmGpus: parsePositiveInt(exported.slurmGpus, DEFAULTS.slurmGpus),
    slurmTime: sanitizeSlurmTime(exported.slurmTime),
    slurmNodeHost: sanitizeOptionalString(exported.slurmNodeHost),
    jupyterPort: sanitizePort(exported.jupyterPort, DEFAULTS.jupyterPort),
    jupyterLocalPort: sanitizePort(exported.jupyterLocalPort, sanitizePort(exported.jupyterPort, DEFAULTS.jupyterPort)),
    autoTunnel: Boolean(exported.autoTunnel),
    env: sanitizeOptionalString(exported.env),
    status: "idle"
  };
}

function parseExportBundle(content: string): ExportedPipeBundle {
  const parsed = JSON.parse(content) as Partial<ExportedPipeBundle>;
  if (parsed.version !== 1 || !Array.isArray(parsed.pipes)) {
    throw new Error("Unsupported or invalid export format");
  }

  for (const pipe of parsed.pipes) {
    if (!pipe || typeof pipe !== "object") {
      throw new Error("Invalid pipe entry in import file");
    }
    const pipeType = (pipe as ExportedPipeConfig).type;
    if (pipeType !== "slurm-jupyter" && pipeType !== "tensorflow-stream" && pipeType !== "custom") {
      throw new Error(`Invalid pipe type in import: ${String(pipeType)}`);
    }
  }

  return parsed as ExportedPipeBundle;
}

async function resolvePipeSelection(pipes: PipeConfig[], item?: PipeTreeItem): Promise<PipeConfig | undefined> {
  if (item?.pipe) {
    return item.pipe;
  }

  if (pipes.length === 0) {
    vscode.window.showInformationMessage("No pipes configured yet.");
    return undefined;
  }

  const pick = await vscode.window.showQuickPick(
    pipes.map((p) => ({
      label: p.name,
      description: `${p.type}${p.secretKey ? "  |  secret" : ""}`,
      pipe: p
    })),
    { placeHolder: "Select a pipe" }
  );

  return pick?.pipe;
}

async function promptForPipe(): Promise<PipeConfig | undefined> {
  const setupMode = await vscode.window.showQuickPick(
    [
      { label: "Guided setup", value: "guided" as const },
      { label: "Full command (one-step)", value: "full" as const }
    ],
    { placeHolder: "Choose pipe setup mode" }
  );

  if (!setupMode) {
    return undefined;
  }

  const name = await vscode.window.showInputBox({
    prompt: "Pipe name",
    validateInput: (value) => (value.trim().length === 0 ? "Name is required" : null)
  });
  if (!name) {
    return undefined;
  }

  if (setupMode.value === "full") {
    const fullCommand = await vscode.window.showInputBox({
      prompt: "Full command to run for this pipe",
      placeHolder: "Example: ssh user@host \"cd ~/proj && ./start-service.sh\"",
      validateInput: (value) => (value.trim().length === 0 ? "Command is required" : null)
    });

    if (!fullCommand) {
      return undefined;
    }

    return {
      id: createId(name),
      name,
      type: "custom",
      workdir: "~",
      command: fullCommand.trim(),
      status: "idle"
    };
  }

  const typePick = await vscode.window.showQuickPick(
    [
      { label: "slurm-jupyter", value: "slurm-jupyter" as PipeType },
      { label: "tensorflow-stream", value: "tensorflow-stream" as PipeType },
      { label: "custom", value: "custom" as PipeType }
    ],
    { placeHolder: "Pipe type" }
  );
  const selectedType = typePick?.value;

  if (!selectedType) {
    return undefined;
  }

  const sshHost = await promptForSshHost();

  const workdir = await vscode.window.showInputBox({
    prompt: "Working directory",
    value: "~",
    validateInput: (value) => (value.trim().length === 0 ? "Working directory is required" : null)
  });

  if (!workdir) {
    return undefined;
  }

  const base: PipeConfig = {
    id: createId(name),
    name,
    type: selectedType,
    sshHost: sshHost?.trim() || undefined,
    workdir: workdir.trim(),
    status: "idle"
  };

  if (selectedType === "slurm-jupyter") {
    const partition = await vscode.window.showInputBox({ prompt: "Slurm partition", value: DEFAULTS.slurmPartition });
    if (partition === undefined) {
      return undefined;
    }

    const gpusRaw = await vscode.window.showInputBox({
      prompt: "GPU count",
      value: String(DEFAULTS.slurmGpus),
      validateInput: (value) => validatePositiveIntegerText(value, "GPU count")
    });
    if (gpusRaw === undefined) {
      return undefined;
    }

    const time = await vscode.window.showInputBox({
      prompt: "Slurm time (HH:MM:SS)",
      value: DEFAULTS.slurmTime,
      validateInput: (value) => validateSlurmTimeText(value)
    });
    if (time === undefined) {
      return undefined;
    }

    const slurmNodeHost = await vscode.window.showInputBox({
      prompt: "Slurm node host for tunnel target (optional, e.g. dgx01; default localhost)",
      value: ""
    });
    if (slurmNodeHost === undefined) {
      return undefined;
    }

    const portRaw = await vscode.window.showInputBox({
      prompt: "Jupyter remote port",
      value: String(DEFAULTS.jupyterPort),
      validateInput: (value) => validatePortText(value, "Remote port")
    });
    if (portRaw === undefined) {
      return undefined;
    }

    const remotePort = sanitizePort(portRaw, DEFAULTS.jupyterPort);
    const localPortRaw = await vscode.window.showInputBox({
      prompt: "Jupyter local port for SSH tunnel",
      value: String(remotePort),
      validateInput: (value) => validatePortText(value, "Local port")
    });
    if (localPortRaw === undefined) {
      return undefined;
    }

    const tunnelPick = await vscode.window.showQuickPick(["yes", "no"], {
      title: "Auto-start SSH tunnel?",
      placeHolder: "Choose whether to auto-run ssh -N -L ... when starting this pipe"
    });
    if (!tunnelPick) {
      return undefined;
    }

    const env = await vscode.window.showInputBox({ prompt: "Optional env activate script path", value: "" });
    if (env === undefined) {
      return undefined;
    }

    return {
      ...base,
      slurmPartition: partition.trim() || DEFAULTS.slurmPartition,
      slurmGpus: parsePositiveInt(gpusRaw, DEFAULTS.slurmGpus),
      slurmTime: sanitizeSlurmTime(time),
      slurmNodeHost: slurmNodeHost.trim() || undefined,
      jupyterPort: remotePort,
      jupyterLocalPort: sanitizePort(localPortRaw, remotePort),
      autoTunnel: tunnelPick === "yes",
      env: env.trim() || undefined
    };
  }

  if (selectedType === "tensorflow-stream") {
    const command = await vscode.window.showInputBox({
      prompt: "TensorFlow service command",
      value: "python -m tensorflow_serving.model_servers.main"
    });

    if (command === undefined) {
      return undefined;
    }

    return {
      ...base,
      command: command.trim() || undefined
    };
  }

  const command = await vscode.window.showInputBox({
    prompt: "Custom command",
    validateInput: (value) => (value.trim().length === 0 ? "Command is required" : null)
  });

  if (!command) {
    return undefined;
  }

  return {
    ...base,
    command: command.trim()
  };
}

function validatePositiveIntegerText(value: string, field: string): string | null {
  if (!/^\d+$/.test(value.trim())) {
    return `${field} must be a positive integer`;
  }
  const parsed = Number.parseInt(value, 10);
  if (parsed <= 0) {
    return `${field} must be greater than 0`;
  }
  return null;
}

function validatePortText(value: string, field: string): string | null {
  if (!/^\d+$/.test(value.trim())) {
    return `${field} must be an integer between 1 and 65535`;
  }
  const parsed = Number.parseInt(value, 10);
  if (parsed < 1 || parsed > 65535) {
    return `${field} must be an integer between 1 and 65535`;
  }
  return null;
}

function validateSlurmTimeText(value: string): string | null {
  if (!/^\d{2}:\d{2}:\d{2}$/.test(value.trim())) {
    return "Time must be in HH:MM:SS format";
  }

  const [, mm, ss] = value.trim().split(":").map((n) => Number.parseInt(n, 10));
  if (mm > 59 || ss > 59) {
    return "Minutes and seconds must be <= 59";
  }

  return null;
}

function sanitizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function parsePositiveInt(value: unknown, fallback: number): number {
  const numeric = typeof value === "number" ? value : Number.parseInt(String(value || ""), 10);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return fallback;
  }
  return Math.floor(numeric);
}

function sanitizePort(value: unknown, fallback: number): number {
  const numeric = typeof value === "number" ? value : Number.parseInt(String(value || ""), 10);
  if (!Number.isFinite(numeric) || numeric < 1 || numeric > 65535) {
    return fallback;
  }
  return Math.floor(numeric);
}

function getLocalTunnelPort(pipe: PipeConfig): number | undefined {
  if (pipe.type !== "slurm-jupyter") {
    return undefined;
  }
  const remotePort = sanitizePort(pipe.jupyterPort, DEFAULTS.jupyterPort);
  return sanitizePort(pipe.jupyterLocalPort, remotePort);
}

async function ensureAvailableTunnelPort(store: PipeStore, pipe: PipeConfig): Promise<PipeConfig> {
  const preferredPort = getLocalTunnelPort(pipe);
  if (!preferredPort) {
    return pipe;
  }

  const currentlyAvailable = await isLocalPortAvailable(preferredPort);
  if (currentlyAvailable) {
    return pipe;
  }

  const reservedByRunningPipes = new Set<number>(
    store
      .getAll()
      .filter((candidate) => candidate.id !== pipe.id && candidate.status === "running")
      .map((candidate) => getLocalTunnelPort(candidate))
      .filter((port): port is number => typeof port === "number")
  );

  let fallbackPort = preferredPort + 1;
  while (fallbackPort <= 65535) {
    if (reservedByRunningPipes.has(fallbackPort)) {
      fallbackPort += 1;
      continue;
    }

    if (await isLocalPortAvailable(fallbackPort)) {
      vscode.window.showWarningMessage(
        `Port ${preferredPort} is busy, so ${pipe.name} tunnel will use local port ${fallbackPort}.`
      );
      return { ...pipe, jupyterLocalPort: fallbackPort };
    }
    fallbackPort += 1;
  }

  throw new Error(
    `No free local port found for ${pipe.name} tunnel (starting at ${preferredPort}). Close other tunnels and retry.`
  );
}

function isLocalPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    const cleanup = () => {
      server.removeAllListeners();
    };

    server.once("error", () => {
      cleanup();
      resolve(false);
    });

    server.listen(port, "127.0.0.1", () => {
      server.close(() => {
        cleanup();
        resolve(true);
      });
    });
  });
}

function sanitizeSlurmTime(value: unknown): string {
  if (typeof value !== "string") {
    return DEFAULTS.slurmTime;
  }
  const trimmed = value.trim();
  if (validateSlurmTimeText(trimmed) !== null) {
    return DEFAULTS.slurmTime;
  }
  return trimmed;
}

function createId(name: string): string {
  return `${Date.now()}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

async function promptForSshHost(): Promise<string | undefined> {
  const config = vscode.workspace.getConfiguration("pipeManager");
  const defaultSshHost = config.get<string>("defaultSshHost", "").trim();
  let sshConfigPath = config.get<string>("sshConfigPath", "").trim();

  if (!sshConfigPath) {
    sshConfigPath = path.join(os.homedir(), ".ssh", "config");
  }

  let hosts = await parseSshConfigHosts(sshConfigPath);
  if (hosts.length === 0) {
    const action = await vscode.window.showQuickPick(
      [
        { label: "Provide SSH config path", value: "path" },
        { label: "Enter host manually", value: "manual" },
        { label: "Skip (local pipe)", value: "skip" }
      ],
      {
        title: "No SSH hosts found",
        placeHolder: `Could not read hosts from ${sshConfigPath}`
      }
    );

    if (!action || action.value === "skip") {
      return undefined;
    }

    if (action.value === "path") {
      const customPath = await vscode.window.showInputBox({
        title: "SSH config path",
        prompt: "Provide path to SSH config file",
        value: sshConfigPath,
        validateInput: (value) => (value.trim().length === 0 ? "Path is required" : null)
      });

      if (!customPath) {
        return undefined;
      }

      const resolvedCustomPath = expandHomePath(customPath.trim());
      await config.update("sshConfigPath", resolvedCustomPath, vscode.ConfigurationTarget.Global);
      hosts = await parseSshConfigHosts(resolvedCustomPath);

      if (hosts.length === 0) {
        vscode.window.showWarningMessage(`No SSH host aliases found in ${resolvedCustomPath}.`);
      }
    }

    if (action.value === "manual" || hosts.length === 0) {
      const manual = await vscode.window.showInputBox({
        prompt: "SSH host (leave empty for local)",
        value: defaultSshHost
      });
      return manual?.trim() || undefined;
    }
  }

  const pick = await vscode.window.showQuickPick(
    [
      ...hosts.map((host) => ({ label: host, value: host })),
      { label: "Enter manually...", value: "__manual__" },
      { label: "Skip (local pipe)", value: "__skip__" }
    ],
    {
      title: "Select SSH host",
      placeHolder: "Choose host alias from SSH config"
    }
  );

  if (!pick || pick.value === "__skip__") {
    return undefined;
  }

  if (pick.value === "__manual__") {
    const manual = await vscode.window.showInputBox({
      prompt: "SSH host (leave empty for local)",
      value: defaultSshHost
    });
    return manual?.trim() || undefined;
  }

  return pick.value;
}

function expandHomePath(inputPath: string): string {
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

async function parseSshConfigHosts(configPathRaw: string): Promise<string[]> {
  try {
    const content = await fs.readFile(expandHomePath(configPathRaw), "utf8");
    const hosts = new Set<string>();

    for (const line of content.split(/\r?\n/)) {
      const stripped = line.split("#")[0].trim();
      if (!stripped) {
        continue;
      }

      const match = stripped.match(/^Host\s+(.+)$/i);
      if (!match) {
        continue;
      }

      const hostPatterns = match[1].trim().split(/\s+/);
      for (const pattern of hostPatterns) {
        if (!pattern || pattern.includes("*") || pattern.includes("?") || pattern.startsWith("!")) {
          continue;
        }
        hosts.add(pattern);
      }
    }

    return Array.from(hosts).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}
