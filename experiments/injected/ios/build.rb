# frozen_string_literal: true

require 'digest'
require 'json'
require_relative 'relay'

class Build
  def initialize(pilot, output)
    @pilot = Pathname(pilot).realpath
    @out = Pathname(output).expand_path
    @ios = @out / 'app/ios'
  end

  def run
    Relay.control(Relay.stage(@pilot, @out))
    run_command(@ios.parent, @out / 'npm.log', 'npm', 'ci', '--no-audit', '--no-fund')
    lock = (@ios / 'Podfile.lock').binread
    run_command(@ios, @out / 'pods.log', 'pod', 'install', '--deployment')
    raise 'Podfile.lock changed' unless (@ios / 'Podfile.lock').binread == lock
    codegen = @ios / 'build/generated/ios/ReactCodegen'
    provider = (codegen / 'RCTThirdPartyComponentsProvider.mm').read
    %w[RNSScreen RNCSafeAreaProvider].each { |name| raise "Missing #{name}" unless provider.include?(%("#{name}")) }
    raise 'Missing storage codegen' unless (codegen / 'rnasyncstorageJSI.h').file?

    build('control', 'Debug')
    Relay.inject(@ios)
    build('injected', 'Debug')
    build('release', 'Release')
    verify
  ensure
    Relay.check_input(@pilot)
  end

  def verify
    manifest = { pilot: Relay::REVISION, rnbox: Relay.git(Relay::ROOT, 'rev-parse', 'HEAD') }
    %w[control injected release].each do |variant|
      manifest[variant] = inspect_app(variant)
    end
    (@out / 'manifest.json').write(JSON.pretty_generate(manifest) + "\n")
    puts JSON.pretty_generate(manifest)
  end

  private

  def run_command(dir, log, *args)
    puts "Running #{args.join(' ')}"
    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    ok = system(*args, chdir: dir, out: log.to_s, err: [:child, :out])
    elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - started
    puts format('%.1f s, log %s', elapsed, log)
    raise "Command failed, see #{log}" unless ok
  end

  def build(variant, config)
    dest = @out / variant
    dest.mkdir
    derived = @out / 'DerivedData'
    run_command(@ios, dest / 'build.log', 'xcodebuild', '-workspace', 'Relay.xcworkspace', '-scheme', 'Relay',
                '-configuration', config, '-sdk', 'iphonesimulator', '-destination', 'generic/platform=iOS Simulator',
                '-derivedDataPath', derived.to_s, '-jobs', '4', 'ARCHS=arm64', 'ONLY_ACTIVE_ARCH=YES',
                'CODE_SIGNING_ALLOWED=NO', 'LD_GENERATE_MAP_FILE=YES', 'build')
    products = derived / "Build/Products/#{config}-iphonesimulator"
    intermediates = derived / "Build/Intermediates.noindex/Relay.build/#{config}-iphonesimulator/Relay.build"
    FileUtils.cp_r(products / 'Relay.app', dest)
    FileUtils.cp(intermediates / 'Objects-normal/arm64/Relay.LinkFileList', dest)
    FileUtils.cp(intermediates.glob('*LinkMap*'), dest)
    FileUtils.cp(@ios / 'Relay.xcodeproj/project.pbxproj', dest)
    FileUtils.cp_r(@ios / 'Relay', dest)
  end

  def inspect_app(variant)
    dest = @out / variant
    app = dest / 'Relay.app'
    json, status = Open3.capture2('plutil', '-convert', 'json', '-o', '-', (app / 'Info.plist').to_s)
    raise 'Cannot read Info.plist' unless status.success?
    plist = JSON.parse(json)
    identifier = variant == 'control' ? Relay::CONTROL : Relay::INJECTED
    raise "Wrong bundle for #{variant}" unless plist['CFBundleIdentifier'] == identifier &&
      plist['DTPlatformName'] == 'iphonesimulator' && !plist.key?('RNBoxBuildKey') && !plist.key?('CFBundleURLTypes')
    %w[LaunchScreen.storyboardc PrivacyInfo.xcprivacy RNCAsyncStorage_resources.bundle].each do |resource|
      raise "Missing #{resource}" unless (app / resource).exist?
    end
    raise 'Missing Release bundle' if variant == 'release' && !(app / 'main.jsbundle').size?
    objects = (dest / 'Relay.LinkFileList').readlines(chomp: true).map { |line| File.basename(line) }
    expected = %w[AppDelegate.o SceneDelegate.o InjectedProbe.o]
    raise 'Missing Relay object' unless (expected - objects).empty?
    connected = variant == 'injected'
    injected = Relay.host_sources.map { |file| "RNBox_#{File.basename(file, '.*')}.o" } + ['Injection.o']
    actual = objects.grep(/\A(?:RNBox_|Injection\.o)/)
    raise "Wrong link inputs for #{variant}" unless actual.sort == (connected ? injected.sort : [])

    images = [app / 'Relay'] + app.glob('Relay.debug.dylib')
    bytes = images.map do |image|
      arch, status = Open3.capture2('lipo', '-archs', image.to_s)
      raise "Unexpected architecture of #{image}" unless status.success? && arch.strip == 'arm64'
      image.binread
    end.join
    raise "Missing app probe in #{variant}" unless bytes.include?('InjectedProbe') && bytes.include?('E_NOT_INITIALIZED')
    %w[RelayInjection RBConnection RBReactRuntime rnbox-connect.once].each do |marker|
      raise "Unexpected #{marker} presence in #{variant}" unless bytes.include?(marker) == connected
    end
    { id: identifier, objects: actual, sha256: images.to_h { |file| [file.basename.to_s, Digest::SHA256.file(file).hexdigest] } }
  end
end

if $PROGRAM_NAME == __FILE__
  abort 'ruby build.rb /path/to/rnbox-pilot /new/external/output' unless ARGV.size == 2
  Build.new(*ARGV).run
end
