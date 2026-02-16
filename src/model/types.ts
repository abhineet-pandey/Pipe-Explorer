/**
 * Developed by Abhineet Pandey
 * Email: abhineet.pandey89@gmail.com
 * GitHub: abhineet-pandey
 */
export type PipeType = "slurm-jupyter" | "tensorflow-stream" | "custom";

export interface PipeConfig {
  id: string;
  name: string;
  type: PipeType;
  sshHost?: string;
  workdir?: string;
  command?: string;
  slurmPartition?: string;
  slurmGpus?: number;
  slurmTime?: string;
  slurmNodeHost?: string;
  jupyterPort?: number;
  jupyterLocalPort?: number;
  autoTunnel?: boolean;
  env?: string;
  secretKey?: string;
  status: "idle" | "running" | "error";
}

export interface ExportedPipeConfig {
  id: string;
  name: string;
  type: PipeType;
  sshHost?: string;
  workdir?: string;
  command?: string;
  slurmPartition?: string;
  slurmGpus?: number;
  slurmTime?: string;
  slurmNodeHost?: string;
  jupyterPort?: number;
  jupyterLocalPort?: number;
  autoTunnel?: boolean;
  env?: string;
}

export interface ExportedPipeBundle {
  version: 1;
  pipes: ExportedPipeConfig[];
}
