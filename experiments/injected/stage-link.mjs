// Consume the manual server's stdout privately. Never pass its URL as argv.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const [platform, device] = process.argv.slice(2);
assert(device && /^[a-zA-Z0-9-]+$/.test(device));
let link;
try { link = JSON.parse(readFileSync(0, 'utf8')).connectUrl; }
catch { throw new Error('Expected rnbox start --json output'); }
assert(typeof link === 'string' && link.startsWith('rnbox://connect?') && link.length <= 512);
if (platform === 'android') {
  execFileSync('adb', ['-s', device, 'shell', '-T',
    'run-as com.relaytasks.injected sh -c "umask 077 && mkdir -p cache && set -C && cat > cache/rnbox-connect.once"'],
    {input:link});
} else {
  assert.equal(platform, 'ios');
  const dir = execFileSync('xcrun', ['simctl', 'get_app_container', device,
    'local.rnbox.relay.injected', 'data'], {encoding:'utf8'}).trim();
  assert(dir.startsWith('/'));
  writeFileSync(join(dir, 'tmp', 'rnbox-connect.once'), link, {flag:'wx', mode:0o600});
}
