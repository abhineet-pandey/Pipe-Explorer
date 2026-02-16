/**
 * Developed by Abhineet Pandey
 * Email: abhineet.pandey89@gmail.com
 * GitHub: abhineet-pandey
 */
import * as vscode from "vscode";
import { PipeConfig } from "./model/types";

const DEFAULT_JUPYTER_PORT = 8888;

export class PipeTreeItem extends vscode.TreeItem {
  constructor(readonly pipe: PipeConfig) {
    super(pipe.name, vscode.TreeItemCollapsibleState.None);
    const endpoint = pipe.sshHost ? `ssh:${pipe.sshHost}` : "local";
    this.description = `${pipe.type} | ${endpoint}`;
    this.tooltip = `${pipe.name}\nType: ${pipe.type}\nEndpoint: ${endpoint}\nStatus: ${pipe.status}`;
    this.contextValue = "pipeItem";
    this.iconPath = getStatusIcon(pipe.status);
  }
}

function getStatusIcon(status: PipeConfig["status"]): vscode.ThemeIcon {
  if (status === "running") {
    return new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("charts.green"));
  }
  if (status === "error") {
    return new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("charts.red"));
  }
  return new vscode.ThemeIcon("circle-large-outline");
}

class PipeSectionItem extends vscode.TreeItem {
  constructor(
    readonly key: "actions" | "active" | "all" | "ports",
    readonly pipes: PipeConfig[],
    label: string
  ) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.contextValue = "pipeSection";
    this.iconPath = new vscode.ThemeIcon("list-tree");
  }
}

class EmptyItem extends vscode.TreeItem {
  constructor(label: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "pipeEmpty";
    this.iconPath = new vscode.ThemeIcon("dash");
  }
}

class PipeActionItem extends vscode.TreeItem {
  constructor(label: string, commandId: string, icon: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "pipeAction";
    this.iconPath = new vscode.ThemeIcon(icon);
    this.command = {
      command: commandId,
      title: label
    };
  }
}

class PipePortItem extends vscode.TreeItem {
  constructor(readonly pipe: PipeConfig) {
    const remotePort = resolveRemotePort(pipe);
    const localPort = resolveLocalPort(pipe, remotePort);
    const tunnelHost = pipe.slurmNodeHost?.trim() || "localhost";
    const hasPortMapping = typeof localPort === "number" && typeof remotePort === "number";
    const mapping = hasPortMapping ? `${localPort} -> ${tunnelHost}:${remotePort}` : "No port mapping";

    super(pipe.name, vscode.TreeItemCollapsibleState.None);
    this.description = mapping;
    this.tooltip = `${pipe.name}\nType: ${pipe.type}\nPorts: ${mapping}\nStatus: ${pipe.status}`;
    this.contextValue = "pipePort";
    this.iconPath = new vscode.ThemeIcon("plug");
  }
}

type PipeNode = PipeSectionItem | PipeTreeItem | EmptyItem | PipeActionItem | PipePortItem;

function resolveRemotePort(pipe: PipeConfig): number | undefined {
  if (typeof pipe.jupyterPort === "number") {
    return pipe.jupyterPort;
  }
  return pipe.type === "slurm-jupyter" ? DEFAULT_JUPYTER_PORT : undefined;
}

function resolveLocalPort(pipe: PipeConfig, remotePort: number | undefined): number | undefined {
  if (typeof pipe.jupyterLocalPort === "number") {
    return pipe.jupyterLocalPort;
  }
  if (pipe.type === "slurm-jupyter") {
    return remotePort ?? DEFAULT_JUPYTER_PORT;
  }
  return remotePort;
}

function hasPortMapping(pipe: PipeConfig): boolean {
  return typeof resolveRemotePort(pipe) === "number" && typeof resolveLocalPort(pipe, resolveRemotePort(pipe)) === "number";
}

export class PipeTreeDataProvider implements vscode.TreeDataProvider<PipeNode> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<PipeNode | undefined>();
  readonly onDidChangeTreeData: vscode.Event<PipeNode | undefined> = this.onDidChangeTreeDataEmitter.event;

  private pipes: PipeConfig[] = [];

  setPipes(pipes: PipeConfig[]): void {
    this.pipes = pipes;
    this.refresh();
  }

  refresh(): void {
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  getTreeItem(element: PipeNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: PipeNode): PipeNode[] {
    const sorted = [...this.pipes].sort((a, b) => a.name.localeCompare(b.name));
    const active = sorted.filter((p) => p.status === "running");
    const withPorts = sorted.filter((p) => hasPortMapping(p));

    if (!element) {
      return [
        new PipeSectionItem("actions", [], "Options"),
        new PipeSectionItem("active", active, `Active / Connected (${active.length})`),
        new PipeSectionItem("all", sorted, `All Pipes (${sorted.length})`),
        new PipeSectionItem("ports", withPorts, `Ports by Pipe (${withPorts.length})`)
      ];
    }

    if (element instanceof PipeSectionItem) {
      if (element.key === "actions") {
        return [
          new PipeActionItem("Add Pipe", "pipeManager.addPipe", "add"),
          new PipeActionItem("Close Pipe", "pipeManager.closePipe", "close"),
          new PipeActionItem("Import Pipe Config", "pipeManager.importPipes", "import"),
          new PipeActionItem("Export Pipe Config", "pipeManager.exportPipes", "export"),
          new PipeActionItem("Refresh Pipeline", "pipeManager.refresh", "refresh")
        ];
      }

      if (element.pipes.length === 0) {
        return [new EmptyItem(element.key === "ports" ? "No port mappings configured" : "No pipes in this section")];
      }

      if (element.key === "ports") {
        return element.pipes.map((p) => new PipePortItem(p));
      }

      return element.pipes.map((p) => new PipeTreeItem(p));
    }

    return [];
  }
}
