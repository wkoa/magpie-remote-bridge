'use strict';

const { execFile } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { isIP } = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { cancelled, isCancelled } = require('./cancellation');
const { sshConfigArgs, validateHost } = require('./tunnel');

const exec = promisify(execFile);
const ed25519Prefix = Buffer.from('0000000b7373682d6564323535313900000020', 'hex');

function fingerprint(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{68}$/.test(key)) return;
  const bytes = Buffer.from(key, 'base64');
  if (!bytes.subarray(0, ed25519Prefix.length).equals(ed25519Prefix)) return;
  return 'SHA256:' + createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '');
}

function storageKey({ host, sshPort, sshPath, configFile }) {
  const scope = JSON.stringify([host, sshPort, sshPath, configFile]);
  return 'sshHostKey:' + createHash('sha256').update(scope).digest('hex');
}

const disabled = value => value === 'none' || value === '/dev/null';

async function resolveLabTarget(config, signal, run) {
  validateHost(config.host);
  const { stdout } = await run(config.sshPath, ['-G', ...sshConfigArgs(config), config.host], {
    signal, timeout: 8000, maxBuffer: 128 * 1024, windowsHide: true
  });
  const settings = new Map(stdout.split(/\r?\n/).map(line => {
    const space = line.indexOf(' ');
    return [line.slice(0, space), line.slice(space + 1).trim()];
  }));
  // This fallback is only for direct lab targets that intentionally discard both stores.
  // Keep any normal known_hosts, certificate command, DNS, or proxy policy in OpenSSH.
  if (!disabled(settings.get('userknownhostsfile')) || !disabled(settings.get('globalknownhostsfile')) ||
      ['proxycommand', 'proxyjump', 'hostkeyalias', 'knownhostscommand'].some(name =>
        settings.has(name) && settings.get(name) !== 'none') ||
      ![undefined, 'no', 'false'].includes(settings.get('verifyhostkeydns'))) return;
  const address = settings.get('hostname');
  const port = Number(settings.get('port'));
  if (!address || !isIP(address) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !settings.get('hostkeyalgorithms')?.split(',').includes('ssh-ed25519')) return;
  return { address, port, name: port === 22 ? address : '[' + address + ']:' + port };
}

async function sessionKnownHosts(auth, target, key) {
  // Snapshot the verified key for this connection, including any automatic reconnects.
  const file = path.join(path.dirname(auth.controlPath), 'known-host-' + randomBytes(8).toString('hex'));
  await fs.writeFile(file, target.name + ' ssh-ed25519 ' + key + '\n', { mode: 0o600, flag: 'wx' });
  return file;
}

function createHostKeyTrust(state, confirm, run = exec) {
  async function targetFor(config, signal) {
    try { return await resolveLabTarget(config, signal, run); }
    catch (error) {
      if (signal.aborted || isCancelled(error)) throw cancelled();
      // Let the main SSH process show configuration or connection errors.
    }
  }

  return {
    async prepare(config, auth, signal) {
      if (!auth.controlPath) return;
      const pin = state.get(storageKey(config));
      if (!fingerprint(pin?.key)) return;
      const target = await targetFor(config, signal);
      if (target?.name === pin.name) return sessionKnownHosts(auth, target, pin.key);
    },

    async verify(config, auth, signal) {
      if (!auth.controlPath) return;
      const target = await targetFor(config, signal);
      if (!target) return;
      // keyscan only discovers a candidate. Only a matching console fingerprint
      // may authorize it, and the subsequent tunnel verifies possession strictly.
      let stdout;
      try {
        ({ stdout } = await run('ssh-keyscan', ['-T', '5', '-t', 'ed25519', '-p', String(target.port), target.address], {
          signal, timeout: 8000, maxBuffer: 8192, windowsHide: true
        }));
      } catch (error) {
        if (signal.aborted || isCancelled(error)) throw cancelled();
        return;
      }
      const lines = stdout.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#'));
      if (lines.length !== 1) return;
      const [name, type, key, extra] = lines[0].trim().split(/\s+/);
      if (name !== target.name || type !== 'ssh-ed25519' || extra !== undefined) return;
      const candidate = fingerprint(key);
      if (!candidate) return;
      const id = storageKey(config);
      const previous = state.get(id);
      const changed = previous?.name === name && previous.key !== key;
      if (previous?.name === name && previous.key === key && config.knownHostsFile) return;
      const verified = await confirm(target.name, candidate, changed, signal);
      if (signal.aborted || verified === undefined) throw cancelled();
      if (verified.trim() !== candidate) return;
      const file = await sessionKnownHosts(auth, target, key);
      if (signal.aborted) throw cancelled();
      await state.update(id, { name, key });
      return file;
    }
  };
}

module.exports = { createHostKeyTrust };
