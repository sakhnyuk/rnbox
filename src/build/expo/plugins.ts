// Runs only in a child process rooted at the private staging directory.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const load = createRequire(join(root, 'package.json'));
const platform = process.argv[2];
const { AndroidConfig, IOSConfig, XML, withPlugins } = load('expo/config-plugins');
const { expo } = load('./app.json');
const config = withPlugins({ ...expo, _internal: { projectRoot: root } }, expo.plugins);
const scheme = 'exp+' + expo.slug.replace(/[^A-Za-z0-9+.-]/g, '').toLowerCase();

async function apply(name: string, modResults: unknown) {
  const modRequest = { projectRoot: root, platform, platformProjectRoot: join(root, platform!), modName: name };
  const result = await config.mods[platform!][name]({ ...config, modRequest, modResults });
  return result.modResults;
}

// Run the actual native mods. The launcher owns its own URL and discovery services,
// so validate those effects without registering another handler for the ordinary app.
if (platform === 'android') {
  const path = 'android/app/src/main/AndroidManifest.xml';
  const manifest = await AndroidConfig.Manifest.readAndroidManifestAsync(path);
  const application = manifest.manifest.application[0];
  const original = application.$['android:name'];
  application.$['android:name'] = '.MainApplication';
  const output = await apply('manifest', manifest);
  if (!AndroidConfig.Scheme.hasScheme(scheme, output)) throw new Error('Missing development scheme');
  const main = AndroidConfig.Manifest.getMainApplicationOrThrow(output);
  main.$['android:name'] = original;
  const activity = AndroidConfig.Manifest.getMainActivityOrThrow(output);
  activity['intent-filter'] = activity['intent-filter'].filter((filter: any) =>
    !filter.data?.some((data: any) => data.$['android:scheme'] === scheme));
  await AndroidConfig.Manifest.writeAndroidManifestAsync(path, output);
  if (config.mods.android.strings) {
    const strings = await apply('strings', { resources: {} });
    const dir = 'android/app/src/main/res/values';
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'strings.xml'), XML.format(strings));
  }
} else if (platform === 'ios') {
  const plist = load('@expo/plist').default;
  const info = plist.parse(readFileSync('ios/Info.plist', 'utf8'));
  // withInfoPlist updates config.ios.infoPlist after each mod. Seed the provider
  // with plugin values collected during configuration, as Expo prebuild does.
  const output = await apply('infoPlist', { ...structuredClone(info), ...config.ios.infoPlist });
  if (!IOSConfig.Scheme.hasScheme(scheme, output) ||
      !output.NSUserActivityTypes?.includes('$(PRODUCT_BUNDLE_IDENTIFIER).expo.index_route')) {
    throw new Error('Missing development scheme or Router activity');
  }
  info.NSUserActivityTypes = output.NSUserActivityTypes;
  if (output.ExpoLocalization_supportsRTL === false) {
    info.ExpoLocalization_supportsRTL = false;
  }
  writeFileSync('ios/Info.plist', plist.build(info));
  const contents = readFileSync('ios/Podfile', 'utf8');
  const podfile = await apply('podfile', { path: 'ios/Podfile', contents, language: 'ruby' });
  if (!podfile.contents.includes('RNS_GAMMA_ENABLED')) throw new Error('Missing Screens settings');
  writeFileSync('ios/Podfile', podfile.contents);
} else throw new Error('Unsupported platform');
