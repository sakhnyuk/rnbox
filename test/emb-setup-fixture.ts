import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { TestContext } from 'node:test';
import { androidProject } from './android-project.js';
import { writeIOSProject } from './ios-project-fixture.js';

export function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'rnbox-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function file(name: string, value: string) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  }
  const read = (name: string) => readFileSync(join(root, name), 'utf8');
  const rn = '0.88.2';
  const metro = '0.87.3';
  const owner = '@react-native/community-cli-plugin';
  const transformer = '@react-native/metro-babel-transformer';
  const dependencies = { react: '19.3.0', 'react-native': rn, '@react-native/babel-preset': rn,
    '@react-native/metro-config': rn, 'custom-native-module': '1.0.0' };
  file('package.json', JSON.stringify({ dependencies }));
  for (const [name, version] of Object.entries({ ...dependencies, [owner]: rn, [transformer]: rn, metro })) {
    const deps = name === owner ? { metro } : name === '@react-native/metro-config' ? { [transformer]: rn } : {};
    file('node_modules/' + name + '/package.json', JSON.stringify({ name, version, dependencies: deps }));
    file('node_modules/' + name + '/index.js', 'throw Error("must not execute");');
  }
  file('node_modules/custom-native-module/android/build.gradle', '');
  file('app.json', JSON.stringify({ name: 'Example' }));
  file('index.js', `import {AppRegistry} from "react-native"
    import Example from "./Example"
    import {name as component} from './app.json'
    AppRegistry.registerComponent(component,()=>Example)`);
  file('Example.js', 'export default () => null');
  file('babel.config.js', "module.exports={presets:['module:@react-native/babel-preset']}");
  file('metro.config.js', `const {mergeConfig,getDefaultConfig}=require("@react-native/metro-config")
    const options={}
    module.exports=mergeConfig(getDefaultConfig(__dirname),options)`);
  const android = androidProject(root);
  android('app/build.gradle', `react { autolinkLibrariesWithApp() }
    android {
      namespace = 'org.example'
      compileSdk rootProject.ext.compileSdkVersion
      ndkVersion rootProject.ext.ndkVersion
      buildToolsVersion rootProject.ext.buildToolsVersion
      defaultConfig {
        applicationId "org.example.app"
        targetSdkVersion rootProject.ext.targetSdkVersion
      }
      buildTypes { debug { } release { } }
    }
    dependencies { if (hermesEnabled.toBoolean()) { implementation("com.facebook.react:hermes-android") } }`);
  const application = 'android/app/src/main/java/org/example/MainApplication.kt';
  file(application, read(application).replace('// add(CommentPackage())', '').replace('PackageList(this)', 'PackageList( this )'));
  writeIOSProject(root);
  const project = 'ios/App.xcodeproj/project.pbxproj';
  const pbx = JSON.parse(read(project));
  Object.assign(pbx.objects, {
    project: { isa: 'PBXProject', buildConfigurationList: 'projectConfigs' },
    projectConfigs: { isa: 'XCConfigurationList', buildConfigurations: ['dev', 'prod'] },
    dev: { isa: 'XCBuildConfiguration', name: 'Debug', buildSettings: {
      USE_HERMES: 'true', SWIFT_ACTIVE_COMPILATION_CONDITIONS: '$(inherited) DEBUG',
    } },
    prod: { isa: 'XCBuildConfiguration', name: 'Release', buildSettings: { USE_HERMES: 'true' } },
  });
  file(project, JSON.stringify(pbx));
  const scheme = 'ios/App.xcodeproj/xcshareddata/xcschemes/Shared.xcscheme';
  rmSync(join(root, 'ios/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme'));
  file(scheme, `<Scheme><LaunchAction buildConfiguration="Debug">
    <BuildableReference BlueprintIdentifier="app" BlueprintName="App" ReferencedContainer="container:App.xcodeproj"/>
    </LaunchAction></Scheme>`);
  file('ios/App.xcworkspace/contents.xcworkspacedata', '<Workspace><FileRef location="group:App.xcodeproj"/></Workspace>');
  return { root, file, read, application, project, scheme };
}

// Exercise actual OpenStep edits and plutil without committing an Xcode project.
function plist(value: unknown): string {
  if (Array.isArray(value)) return '(\n' + value.map(plist).join(',\n') + '\n)';
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return '{\n' + Object.entries(value).map(([key, item]) =>
    (/^\w+$/.test(key) ? key : JSON.stringify(key)) + ' = ' + plist(item) + ';').join('\n') + '\n}';
}

export function openStepProject(f: ReturnType<typeof fixture>) {
  const pbx = JSON.parse(f.read(f.project));
  pbx.rootObject = 'project';
  pbx.objects.project.mainGroup = 'group';
  pbx.objects.group = { isa: 'PBXGroup', children: [] };
  f.file(f.project, plist(pbx).replace('objects = {', 'objects = {\n/* Begin PBXFileReference section */\n/* Begin PBXBuildFile section */'));
}
