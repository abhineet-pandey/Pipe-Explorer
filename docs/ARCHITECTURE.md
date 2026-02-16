# Architecture

Developed by Abhineet Pandey  
Email: abhineet.pandey89@gmail.com  
GitHub: abhineet-pandey

## Overview
Pipe Explorer is a VS Code extension that manages long-running service "pipes" (for example Slurm + Jupyter) through a tree view and terminal-based execution.

Core principles:
- Keep execution explicit (commands run in VS Code terminals).
- Keep secrets out of exported configuration.
- Keep UI state consistent with runtime terminal state.

## Components

### `src/extension.ts`
Main orchestration layer:
- Registers commands.
- Handles input prompts and validation.
- Supports two setup flows for Add Pipe: guided and full-command one-step.
- Coordinates store updates and tree refresh.
- Creates/owns runtime terminal instances.
- Syncs runtime status when terminals close.
- Parses SSH config hosts.

### `src/store.ts`
Persistence layer over VS Code `globalState`.
- Stores all non-secret pipe config.
- Supports `getAll`, `saveAll`, `upsert`, `remove`.

### `src/tree.ts`
Presentation layer for the sidebar tree:
- Options section (`Add`, `Close`, `Import`, `Export`, `Refresh`).
- `Active / Connected` and `All Pipes` sections.
- Green dot status indicator for running pipes.

### `src/providers/index.ts`
Provider abstraction for command generation:
- `slurm-jupyter`
- `tensorflow-stream`
- `custom`

Each provider builds shell commands only; lifecycle/state remains in `extension.ts`.

### `src/model/types.ts`
Shared schema for runtime and exportable config models.

## Data model

`PipeConfig` includes:
- Identity: `id`, `name`, `type`
- Connection: `sshHost`, `workdir`
- Slurm/Jupyter fields: `slurmPartition`, `slurmGpus`, `slurmTime`, `slurmNodeHost`, `jupyterPort`, `jupyterLocalPort`, `autoTunnel`
- Commands: `command`, `env`
- Secret reference: `secretKey` (key, not secret value)
- Runtime state: `status`

Secrets are stored in VS Code SecretStorage and resolved only at runtime.

## Pipe creation modes
- Guided setup: structured prompts by provider type.
- Full-command setup: single command input, stored as `custom` pipe.

## Runtime lifecycle
1. User starts a pipe.
2. Provider builds start command (and optional tunnel command).
3. Extension launches terminals and marks pipe `running`.
4. If user closes terminals manually, `onDidCloseTerminal` updates stored status to `idle` when no terminals remain.
5. `Close Pipe` stops terminals and sets status `idle`.

## Import/export contract
Export format:
- Versioned JSON: `{ "version": 1, "pipes": [...] }`
- No secret values included.

Import behavior:
- Schema/type validation before merge.
- Invalid values are sanitized to safe defaults.
- Imported pipes are always set to `idle`.

## Error handling
- Command handlers are wrapped with centralized error handling.
- Failures go to a dedicated output channel: `Pipe Explorer`.
- User sees concise error messages via notifications.
