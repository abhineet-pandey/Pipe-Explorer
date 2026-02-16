/**
 * Developed by Abhineet Pandey
 * Email: abhineet.pandey89@gmail.com
 * GitHub: abhineet-pandey
 */
import { PipeConfig } from "../model/types";

function escapeDoubleQuoted(value: string): string {
  return value.split("\\").join("\\\\").split("\"").join("\\\"");
}

function escapeSingleQuoted(value: string): string {
  return value.split("'").join("'\\''");
}

function withOptionalSecret(pipe: PipeConfig, command: string): string {
  if (!pipe.secretKey) {
    return command;
  }

  // Secret is materialized in terminal as PIPE_MANAGER_SECRET for the launched process.
  const escapedSecret = escapeSingleQuoted(pipe.secretKey);
  return `export PIPE_MANAGER_SECRET='${escapedSecret}' && ${command}`;
}

export interface PipeProvider {
  buildStartCommand(pipe: PipeConfig): string;
  buildTunnelCommand?(pipe: PipeConfig): string | undefined;
}

class SlurmJupyterProvider implements PipeProvider {
  buildStartCommand(pipe: PipeConfig): string {
    const host = pipe.sshHost ?? "";
    const workdir = pipe.workdir || "~";
    const port = pipe.jupyterPort ?? 8888;
    const partition = pipe.slurmPartition || "gpu";
    const gpus = pipe.slurmGpus ?? 1;
    const time = pipe.slurmTime || "02:00:00";
    const env = pipe.env ? `source ${pipe.env} && ` : "";

    const inner = withOptionalSecret(pipe, `jupyter lab --no-browser --ip=0.0.0.0 --port=${port}`);
    const remoteCmd = [
      `cd ${workdir}`,
      `srun --partition=${partition} --gres=gpu:${gpus} --time=${time} --pty bash -lc '${escapeSingleQuoted(`${env}${inner}`)}'`
    ].join(" && ");

    if (host.trim().length === 0) {
      return remoteCmd;
    }

    return `ssh ${host} \"${escapeDoubleQuoted(remoteCmd)}\"`;
  }

  buildTunnelCommand(pipe: PipeConfig): string | undefined {
    if (!pipe.autoTunnel || !pipe.sshHost) {
      return undefined;
    }
    const remotePort = pipe.jupyterPort ?? 8888;
    const localPort = pipe.jupyterLocalPort ?? remotePort;
    const tunnelTargetHost = pipe.slurmNodeHost && pipe.slurmNodeHost.trim().length > 0 ? pipe.slurmNodeHost.trim() : "localhost";
    return `ssh -N -L ${localPort}:${tunnelTargetHost}:${remotePort} ${pipe.sshHost}`;
  }
}

class TensorflowStreamProvider implements PipeProvider {
  buildStartCommand(pipe: PipeConfig): string {
    const host = pipe.sshHost ?? "";
    const workdir = pipe.workdir || "~";
    const base = pipe.command?.trim() || "python -m tensorflow_serving.model_servers.main";
    const remoteCmd = withOptionalSecret(pipe, `cd ${workdir} && ${base}`);

    if (host.trim().length === 0) {
      return remoteCmd;
    }

    return `ssh ${host} \"${escapeDoubleQuoted(remoteCmd)}\"`;
  }
}

class CustomProvider implements PipeProvider {
  buildStartCommand(pipe: PipeConfig): string {
    const command = pipe.command?.trim() || "echo 'No command configured for this custom pipe'";
    return withOptionalSecret(pipe, command);
  }
}

const providers: Record<PipeConfig["type"], PipeProvider> = {
  "slurm-jupyter": new SlurmJupyterProvider(),
  "tensorflow-stream": new TensorflowStreamProvider(),
  custom: new CustomProvider()
};

export function getProvider(type: PipeConfig["type"]): PipeProvider {
  return providers[type];
}
