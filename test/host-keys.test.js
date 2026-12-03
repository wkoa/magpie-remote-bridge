'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHostKeyTrust } = require('../src/host-keys');

const config = { host: 'tester@lab-alias', configFile: '/ssh/config', sshPath: 'ssh', sshPort: 2222 };
const address = '192.0.2.1';
const name = '[' + address + ']:2222';
const algorithm = 'ssh-ed25519';
const prefix = Buffer.from('0000000b7373682d6564323535313900000020', 'hex');
const key = byte => Buffer.concat([prefix, Buffer.alloc(32, byte)]).toString('base64');
const fingerprint = encoded => 'SHA256:' + createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('base64').replace(/=+$/, '');

async function fixture(t, confirm, extras = '') {
  const values = new Map();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mpb-test-'));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  const auth = { controlPath: path.join(directory, 'ctl') };
  const signal = new AbortController().signal;
  let offered = key(1);
  const calls = [];
  const trust = createHostKeyTrust({
    get: id => values.get(id), update: async (id, pin) => values.set(id, pin)
  }, confirm, async (command, args, options) => {
    assert.equal(options.signal, signal);
    calls.push(command);
    if (command === 'ssh') {
      assert.deepEqual(args, ['-G', '-F', '/ssh/config', '-p', '2222', config.host]);
      return { stdout: [
        'hostname ' + address, 'port 2222', 'hostkeyalgorithms ' + algorithm,
        'userknownhostsfile /dev/null', 'globalknownhostsfile /dev/null', 'verifyhostkeydns false',
        extras
      ].join('\n') };
    }
    assert.equal(command, 'ssh-keyscan');
    assert.deepEqual(args, ['-T', '5', '-t', 'ed25519', '-p', '2222', address]);
    return { stdout: '# banner\n' + name + ' ' + algorithm + ' ' + offered + '\n' };
  });
  return { trust, auth, signal, values, directory, calls, setOffered: value => { offered = value; } };
}

test('pins only a verified key and snapshots it across same-IP replacement', async t => {
  const prompts = [];
  const f = await fixture(t, async (target, candidate, changed) => {
    prompts.push({ target, candidate, changed });
    return candidate;
  });
  assert.equal(await f.trust.prepare(config, f.auth, f.signal), undefined);
  assert.equal(f.calls.length, 0);
  const first = await f.trust.verify(config, f.auth, f.signal);
  assert.deepEqual(prompts[0], { target: name, candidate: fingerprint(key(1)), changed: false });
  assert.equal(await fs.readFile(first, 'utf8'), name + ' ' + algorithm + ' ' + key(1) + '\n');
  if (process.platform !== 'win32') assert.equal((await fs.stat(first)).mode & 0o777, 0o600);
  const remembered = await f.trust.prepare(config, f.auth, f.signal);
  assert.equal(await fs.readFile(remembered, 'utf8'), await fs.readFile(first, 'utf8'));
  f.setOffered(key(2));
  const replacement = await f.trust.verify({ ...config, knownHostsFile: first }, f.auth, f.signal);
  assert.deepEqual(prompts[1], { target: name, candidate: fingerprint(key(2)), changed: true });
  assert.equal(await fs.readFile(replacement, 'utf8'), name + ' ' + algorithm + ' ' + key(2) + '\n');
  assert.equal(await fs.readFile(first, 'utf8'), name + ' ' + algorithm + ' ' + key(1) + '\n');
});

test('does not save a cancelled or mismatched fingerprint', async t => {
  let answer;
  const f = await fixture(t, async () => answer);
  await assert.rejects(f.trust.verify(config, f.auth, f.signal), { name: 'AbortError' });
  answer = fingerprint(key(2));
  assert.equal(await f.trust.verify(config, f.auth, f.signal), undefined);
  assert.equal(f.values.size, 0);
  assert.deepEqual(await fs.readdir(f.directory), []);
});

test('does not scan targets with normal SSH trust stores or proxy jumps', async t => {
  for (const extra of ['userknownhostsfile /home/test/.ssh/known_hosts', 'proxyjump bastion']) {
    const f = await fixture(t, () => assert.fail('Unexpected fingerprint prompt'), extra);
    assert.equal(await f.trust.verify(config, f.auth, f.signal), undefined);
    assert.deepEqual(f.calls, ['ssh']);
  }
});
