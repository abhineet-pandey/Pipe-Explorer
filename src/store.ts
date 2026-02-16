/**
 * Developed by Abhineet Pandey
 * Email: abhineet.pandey89@gmail.com
 * GitHub: abhineet-pandey
 */
import * as vscode from "vscode";
import { PipeConfig } from "./model/types";

const PIPES_KEY = "pipeManager.pipes";

export class PipeStore {
  constructor(private readonly context: vscode.ExtensionContext) { }

  getAll(): PipeConfig[] {
    return this.context.globalState.get<PipeConfig[]>(PIPES_KEY, []);
  }

  async saveAll(pipes: PipeConfig[]): Promise<void> {
    await this.context.globalState.update(PIPES_KEY, pipes);
  }

  async upsert(pipe: PipeConfig): Promise<void> {
    const pipes = this.getAll();
    const idx = pipes.findIndex((p) => p.id === pipe.id);
    if (idx >= 0) {
      pipes[idx] = pipe;
    } else {
      pipes.push(pipe);
    }
    await this.saveAll(pipes);
  }

  async remove(id: string): Promise<void> {
    const pipes = this.getAll().filter((p) => p.id !== id);
    await this.saveAll(pipes);
  }
}
