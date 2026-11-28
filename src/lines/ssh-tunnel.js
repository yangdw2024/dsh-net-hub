import { findExecutable } from '../platform.js';

export async function getSshLineStatus({ tailscaleIp = null } = {}) {
  const binary = await findExecutable(process.platform === 'win32' ? 'ssh.exe' : 'ssh', [
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    '/usr/bin/ssh',
  ]);
  return {
    id: 'ssh-tunnel',
    installed: Boolean(binary),
    binary,
    templates: {
      reverseTunnel: (localPort = 8045, remotePort = 18045) =>
        `ssh -N -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 127.0.0.1:${remotePort}:127.0.0.1:${localPort} <user>@<vps-host>`,
      proxyJump: tailscaleIp
        ? [
            '# ~/.ssh/config (Dorm / Home PC)',
            'Host host-pc',
            `  HostName ${tailscaleIp}`,
            '  User <your-username>',
            '',
            'Host intranet-server',
            '  HostName <intranet-server-ip>',
            '  User <server-user>',
            '  ProxyJump host-pc',
          ].join('\n')
        : null,
    },
  };
}
