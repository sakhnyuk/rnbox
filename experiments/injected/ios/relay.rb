# frozen_string_literal: true

require 'fileutils'
require 'open3'
require 'pathname'
begin
  require 'xcodeproj'
rescue LoadError
  # Homebrew installs the gem in CocoaPods' private gem directory.
  Gem.use_paths(Gem.dir, Gem.path + [File.expand_path('../../libexec', File.realpath(`command -v pod`.strip))])
  require 'xcodeproj'
end

module Relay
  REVISION = 'e954cb9059af9c512f0d23f438701953fe2fc54f'
  ROOT = Pathname(__dir__).join('../../..').realpath
  HOST = ROOT / 'host/ios'
  CONTROL = 'local.rnbox.relay.control'
  INJECTED = 'local.rnbox.relay.injected'
  module_function

  def git(repo, *args)
    out, status = Open3.capture2('git', '-C', repo.to_s, *args)
    raise "git #{args.first} failed" unless status.success?
    out.strip
  end

  def check_input(repo)
    raise 'Expected clean Relay at pinned revision' unless git(repo, 'rev-parse', 'HEAD') == REVISION &&
      git(repo, 'status', '--porcelain', '-uall').empty?
  end

  def stage(repo, destination)
    check_input(repo)
    parent = destination.dirname.realpath
    [repo.realpath, ROOT].each do |root|
      raise 'Use a new output outside both projects' if parent == root || parent.to_s.start_with?("#{root}/")
    end
    destination.mkdir(0o700)
    app = destination / 'app'
    app.mkdir
    commands = [['git', '-C', repo.to_s, 'archive', REVISION], ['tar', '-xf', '-', '-C', app.to_s]]
    raise 'Cannot export Relay' unless Open3.pipeline(*commands).all?(&:success?)
    app / 'ios'
  end

  def project(ios, identifier)
    project = Xcodeproj::Project.open(ios / 'Relay.xcodeproj')
    raise 'Expected single Relay target' unless project.targets.map(&:name) == ['Relay']
    target = project.targets.first
    configs = target.build_configurations.to_h { |config| [config.name, config.build_settings] }
    raise 'Unknown build configuration' unless configs.keys.sort == %w[Debug Release] &&
      configs.values.all? { |settings| settings['PRODUCT_BUNDLE_IDENTIFIER'] == identifier }
    [project, target, configs]
  end

  def replace_once(source, anchor, replacement)
    raise "Expected one Relay anchor #{anchor.inspect}" unless source.scan(anchor).size == 1
    source.sub(anchor) { replacement }
  end

  def control(ios)
    project, target, configs = project(ios, 'com.relaytasks')
    delegate = ios / 'Relay/AppDelegate.swift'
    updated = replace_once(delegate.read, "    true\n", "    RelayDidFinishLaunching()\n    return true\n")
    probe = ios / 'Relay/InjectedProbe.m'
    raise 'Probe already present' if probe.exist? || (ios / 'Relay/InjectedProbe.h').exist?
    configs.each_value do |settings|
      raise 'Unexpected bridging header' if settings.key?('SWIFT_OBJC_BRIDGING_HEADER')
      settings['PRODUCT_BUNDLE_IDENTIFIER'] = CONTROL
      settings['SWIFT_OBJC_BRIDGING_HEADER'] = 'Relay/InjectedProbe.h'
    end
    FileUtils.cp(%w[InjectedProbe.m InjectedProbe.h].map { |file| File.join(__dir__, file) }, probe.dirname)
    target.add_file_references([project.main_group['Relay'].new_file('Relay/InjectedProbe.m')])
    delegate.write(updated)
    project.save
  end

  def host_sources
    target = Xcodeproj::Project.open(HOST / 'RNBox.xcodeproj').targets.fetch(0)
    files = target.source_build_phase.files_references.map(&:path)
    raise 'Unexpected host sources' unless files.delete('main.m') && files.include?('Runtime.mm') &&
      files.all? { |name| name.match?(/\A\w+\.mm?\z/) }
    files
  end

  def inject(ios)
    project, target, configs = project(ios, CONTROL)
    staged = ios / 'RNBox'
    raise 'Injection already present' if staged.exist?
    delegate = ios / 'Relay/SceneDelegate.swift'
    source = replace_once(delegate.read, "  var reactNativeFactory: RCTReactNativeFactory?\n", <<~SWIFT.gsub(/^(?=.)/, '  '))
      var reactNativeFactory: RCTReactNativeFactory?
      #if DEBUG && RNBOX_INJECTED
      private var injection: RelayInjection?

      func sceneDidDisconnect(_ scene: UIScene) {
        guard let injection else { return }
        injection.close()
        self.injection = nil
        window = nil
      }
      #endif
    SWIFT
    source = replace_once(source, '    reactNativeFactory?.startReactNative(', <<~SWIFT.gsub(/^(?=.)/, '    ').chomp)
      #if DEBUG && RNBOX_INJECTED
      if let window, let owner = RelayInjection.connect(to: window) {
        injection = owner
        return
      }
      #endif
      reactNativeFactory?.startReactNative(
    SWIFT
    files = host_sources
    staged.mkdir
    FileUtils.cp(HOST.glob('*.h'), staged)
    FileUtils.cp(%w[Injection.h Injection.m].map { |file| File.join(__dir__, file) }, staged)
    group = project.main_group.new_group('RNBox', 'RNBox')
    refs = files.map do |file|
      name = "RNBox_#{file}"
      FileUtils.cp(HOST / file, staged / name)
      group.new_file(name)
    end
    target.add_file_references(refs + [group.new_file('Injection.m')])
    configs.each_value { |settings| settings['PRODUCT_BUNDLE_IDENTIFIER'] = INJECTED }
    configs['Debug']['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = '$(inherited) RNBOX_INJECTED'
    configs['Debug']['SWIFT_OBJC_BRIDGING_HEADER'] = 'RNBox/Injection.h'
    configs['Release']['EXCLUDED_SOURCE_FILE_NAMES'] = ['$(inherited)', 'RNBox_*.m', 'RNBox_*.mm', 'Injection.m']
    delegate.write(source)
    project.save
  end
end
