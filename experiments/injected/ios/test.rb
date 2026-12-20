# frozen_string_literal: true

require 'tmpdir'
require 'minitest/autorun'
require_relative 'relay'

PILOT = Pathname(ARGV.shift || abort('ruby test.rb /path/to/rnbox-pilot')).realpath

class InjectionTest < Minitest::Test
  def setup
    @dir = Pathname(Dir.mktmpdir)
    @ios = Relay.stage(PILOT, @dir / 'output')
    @scene = @ios / 'Relay/SceneDelegate.swift'
    @app = @ios / 'Relay/AppDelegate.swift'
    Relay.control(@ios)
  end

  def teardown
    FileUtils.remove_entry_secure(@dir.to_s)
    Relay.check_input(PILOT)
  end

  def test_unchanged_application
    _, target, = Relay.project(@ios, Relay::CONTROL)
    assert_equal %w[AppDelegate.swift InjectedProbe.m SceneDelegate.swift],
                 target.source_build_phase.files_references.map { |ref| File.basename(ref.path) }.sort
    assert_includes @app.read, 'RelayDidFinishLaunching()'
    assert_equal (PILOT / 'ios/Relay/SceneDelegate.swift').read, @scene.read
    baseline = @ios.parent.glob('**/*', File::FNM_DOTMATCH).select(&:file?).to_h { |path| [path, path.binread] }
    Relay.inject(@ios)
    assert_equal [@scene, @ios / 'Relay.xcodeproj/project.pbxproj'].sort,
                 baseline.keys.reject { |path| baseline[path] == path.binread }.sort
    assert_equal baseline[@scene], @scene.read.gsub(/^ +#if DEBUG && RNBOX_INJECTED\n.*?^ +#endif\n/m, '')
    assert_operator @scene.read.index('window = UIWindow'), :<, @scene.read.index('RelayInjection.connect')
    assert_operator @scene.read.index('RelayInjection.connect'), :<, @scene.read.index('startReactNative')
    assert_raises(RuntimeError) { Relay.inject(@ios) }
  end

  def test_configuration_and_sources
    Relay.inject(@ios)
    _, target, settings = Relay.project(@ios, Relay::INJECTED)
    assert_equal 'Relay/InjectedProbe.h', settings['Release']['SWIFT_OBJC_BRIDGING_HEADER']
    assert_equal 'RNBox/Injection.h', settings['Debug']['SWIFT_OBJC_BRIDGING_HEADER']
    refute settings['Release'].key?('SWIFT_ACTIVE_COMPILATION_CONDITIONS')
    assert_includes settings['Debug']['SWIFT_ACTIVE_COMPILATION_CONDITIONS'], 'RNBOX_INJECTED'
    patterns = settings['Release']['EXCLUDED_SOURCE_FILE_NAMES']
    references = target.source_build_phase.files_references.map(&:real_path)
    assert references.all?(&:file?)
    excluded, shared = references.partition { |ref| patterns.any? { |p| File.fnmatch?(p, ref.basename.to_s) } }
    assert_equal %w[AppDelegate.swift InjectedProbe.m SceneDelegate.swift], shared.map { |ref| ref.basename.to_s }.sort
    assert_equal [@ios / 'RNBox/Injection.m'], excluded.reject { |ref| ref.basename.to_s.start_with?('RNBox_') }
    Relay.host_sources.each do |file|
      path = @ios / "RNBox/RNBox_#{file}"
      assert_includes excluded, path
      assert_equal (Relay::HOST / file).binread, path.binread
      refute_includes path.read, 'InjectedProbe'
    end
    source = (@ios / 'RNBox/Injection.m').read
    refute_includes source, 'InjectedProbe'
    refute_match(/getenv|unsetenv/, source)
    assert_includes source, 'if (decided) return injected ? [self new] : nil'
    assert_operator source.index('removeItemAtPath'), :<, source.index('RBConnectionRequest')
  end

  def test_unrecognized_delegate
    @scene.write(@scene.read.sub('startReactNative', 'customLaunch'))
    assert_raises(RuntimeError) { Relay.inject(@ios) }
    refute (@ios / 'RNBox').exist?
    Relay.project(@ios, Relay::CONTROL)
  end

  def test_output_must_be_fresh_and_external
    assert_raises(Errno::EEXIST) { Relay.stage(PILOT, @dir) }
    [PILOT, Relay::ROOT].each do |repo|
      assert_raises(RuntimeError) { Relay.stage(PILOT, repo / 'must-not-create') }
    end
  end
end
