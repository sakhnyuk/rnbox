'use strict';

const { createHash } = require('node:crypto');
const { lstatSync, readFileSync, realpathSync } = require('node:fs');
const { homedir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { withFinalizedMod } = require('expo/config-plugins');

const platform = '__PLATFORM__';

// Only prebuild needs the local tools installation. Ordinary config evaluation
// must not load the private registry or put its contents in Expo's config.
module.exports = config => {
  // Expo serializes the resolved plugin list into public app.config. Keep
  // the registered mod and leave the array being evaluated by Expo intact.
  if (Array.isArray(config.plugins)) {
    config = { ...config, plugins: config.plugins.filter(plugin => plugin !== '__PLUGIN__') };
  }
  return withFinalizedMod(config, [platform, replay]);
};

async function replay(mod) {
  const request = mod.modRequest;
  if (request.introspect || request.platform !== platform) return mod;
  try {
    const root = realpathSync(request.projectRoot);
    if (root !== realpathSync(join(__dirname, '../..'))) throw Error();
    const key = createHash('sha256').update(JSON.stringify(root)).digest('hex');
    const home = resolve(process.env.RNBOX_HOME ?? join(homedir(), '.rnbox'));
    let file = home;
    for (const name of ['', 'embedded', 'setup', key + '.json']) {
      file = join(file, name);
      const stat = lstatSync(file);
      const isFile = name.endsWith('.json');
      if (stat.uid !== process.getuid() || (stat.mode & 0o777) !== (isFile ? 0o600 : 0o700) ||
          !(isFile ? stat.isFile() && stat.nlink === 1 : stat.isDirectory())) throw Error();
    }
    const { sourceRoot, installation } = JSON.parse(readFileSync(file, 'utf8'));
    if (installation.projectRoot !== root || installation.platform !== platform || realpathSync(sourceRoot) !== sourceRoot) throw Error();
    const entry = join(sourceRoot, 'dist/src/embedded-setup/expo-replay.js');
    if (realpathSync(entry) !== entry) throw Error();
    const { replayExpoNative } = await import(pathToFileURL(entry).href);
    await replayExpoNative(root, platform);
    return mod;
  } catch {
    throw Error('RNBox prebuild stopped. Check the local installation, RNBOX_HOME and managed files before retrying.');
  }
}
