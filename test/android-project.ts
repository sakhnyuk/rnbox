import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function androidProject(root: string, source = 'main', packages = '') {
  function file(name: string, text: string) {
    const path = join(root, 'android', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  file('gradle.properties', 'hermesEnabled=true\nnewArchEnabled=true\n');
  file('settings.gradle', "include ':app'\nex.autolinkLibrariesFromCommand()");
  file('build.gradle', `buildscript {
    ext {
      buildToolsVersion = "37.0.0"
      minSdkVersion = 24
      compileSdkVersion = 37
      targetSdkVersion = 36
      ndkVersion = "27.1.12297006"
      kotlinVersion = "2.2.0"
    }
  }`);
  file('app/build.gradle', `react { autolinkLibrariesWithApp() }
android {
  namespace "org.example"
  defaultConfig {
    applicationId "org.example"
  }
}`);
  file('app/src/main/AndroidManifest.xml', `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application android:name=".MainApplication" android:usesCleartextTraffic="\${usesCleartextTraffic}">
      <activity android:name=".MainActivity" android:exported="true">
        <intent-filter><action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" /></intent-filter>
      </activity>
    </application></manifest>`);
  const path = 'app/src/' + source + '/java/org/example/';
  file(path + 'MainApplication.kt', `package org.example
class MainApplication : Application(), ReactApplication {
  override val reactHost: ReactHost by lazy {
    getDefaultReactHost(context = applicationContext,
      packageList = PackageList(this).packages.apply {
        // add(CommentPackage())
        ${packages}
      },
    )
  }
  override fun onCreate() {
    super.onCreate()
    loadReactNative(this)
  }
}`);
  file(path + 'MainActivity.kt', `package org.example
class MainActivity : ReactActivity() {
  override fun getMainComponentName(): String = "Example"
  override fun createReactActivityDelegate(): ReactActivityDelegate =
    DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)
}`);
  return file;
}
