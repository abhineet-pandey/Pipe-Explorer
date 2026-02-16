# Operations Guide

Developed by Abhineet Pandey  
Email: abhineet.pandey89@gmail.com  
GitHub: abhineet-pandey

## Development

### Prerequisites
- Node.js 20+
- npm 10+
- VS Code 1.85+

### Build
```bash
npm install
npm run compile
```

### Local run
- Open project in VS Code
- Press `F5` (Extension Development Host)

## Production readiness checklist
- Validate command generation for each provider against target infra.
- Confirm SSH host aliases resolve from `~/.ssh/config` or `pipeManager.sshConfigPath`.
- Verify secrets are configured through `Set Pipe Secret` and never exported.
- Validate Slurm tunnel target (`slurmNodeHost`) for your cluster.
- Smoke test import/export roundtrip.

## Security model
- Secret values are stored only in VS Code SecretStorage.
- Export JSON excludes secret values by design.
- Commands execute in user terminals; extension does not escalate privileges.

## Troubleshooting

### Pipe shows running after command ended
- Close the corresponding pipe terminal.
- Use `Close Pipe` from the pipe row or options section.
- Press `Refresh Pipeline`.

### SSH hosts not listed
- Ensure `~/.ssh/config` exists and contains `Host` aliases.
- Set custom path in `pipeManager.sshConfigPath`.

### Tunnel target is wrong for Slurm jobs
- Set `slurmNodeHost` (for example `dgx01`) in pipe config.
- Tunnel format should be:
  `ssh -N -L <localPort>:<slurmNodeHost>:<remotePort> <sshHost>`

### Import failed
- Ensure JSON matches versioned format:
  `{ "version": 1, "pipes": [...] }`
