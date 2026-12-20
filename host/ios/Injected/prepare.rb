# frozen_string_literal: true

require 'fileutils'
require 'pathname'
begin
  require 'xcodeproj'
rescue LoadError
  # CocoaPods from Homebrew uses a private gem directory.
  pod = File.realpath(`command -v pod`.strip)
  Gem.use_paths(Gem.dir, Gem.path + [File.expand_path('../../libexec', pod)])
  require 'xcodeproj'
end

if ARGV == ['--version']
  puts Xcodeproj::VERSION
  exit
end

# Invoked only inside the staged ios/ directory, after CocoaPods.
name, identifier = ARGV
abort unless name.match?(/\A[A-Za-z_]\w*\z/) && identifier
root = Pathname.pwd
host = Pathname(__dir__).parent
project = Xcodeproj::Project.open(root / "#{name}.xcodeproj")
abort unless project.targets.map(&:name) == [name]
target = project.targets.first
settings = target.build_configurations.to_h { |c| [c.name, c.build_settings] }
abort unless settings.keys.sort == %w[Debug Release]
debug = settings.fetch('Debug')
release = settings.fetch('Release')
abort unless target.source_build_phase.files_references.all? do |ref|
  ref.real_path.realpath == root / ref.path
end

# Use exactly the same runtime compilation units as Managed, without its main.
sources = Xcodeproj::Project.open(host / 'RNBox.xcodeproj').targets.fetch(0).source_build_phase.files_references.map(&:path)
abort unless sources.delete('main.m') && sources.include?('Host.m') && sources.include?('Runtime.mm')
stage = root / 'RNBoxInjected'
stage.mkdir
FileUtils.cp(host.glob('*.h'), stage)
group = project.main_group.new_group('RNBoxInjected', stage.basename.to_s)
files = sources.map do |file|
  abort unless file.match?(/\A\w+\.mm?\z/)
  FileUtils.cp(host / file, stage / "RNBox_#{file}")
  group.new_file("RNBox_#{file}")
end
FileUtils.cp(host / 'Injected/Scene.swift', stage / 'RNBox_Scene.swift')
target.add_file_references(files + [group.new_file('RNBox_Scene.swift')])

bridge = debug['SWIFT_OBJC_BRIDGING_HEADER']
abort if bridge && !bridge.match?(%r{\A[\w.-]+(?:/[\w.-]+)*\z})
(stage / 'Bridge.h').write((bridge ? "#import \"../#{bridge}\"\n" : '') + "#import \"Host.h\"\n")
abort unless debug['INFOPLIST_FILE'] == "#{name}/Info.plist"
info = Xcodeproj::Plist.read_from_path(root / debug['INFOPLIST_FILE'])
scene = info.fetch('UIApplicationSceneManifest').fetch('UISceneConfigurations')
            .fetch('UIWindowSceneSessionRoleApplication').fetch(0)
abort unless scene.fetch('UISceneDelegateClassName') == '$(PRODUCT_MODULE_NAME).SceneDelegate'
scene['UISceneDelegateClassName'] = '$(PRODUCT_MODULE_NAME).RNBoxSceneDelegate'
info['RNBoxBuildKey'] = '$(RNBOX_BUILD_KEY)'
Xcodeproj::Plist.write_to_path(info, stage / 'Debug.plist')

debug['PRODUCT_BUNDLE_IDENTIFIER'] = identifier
debug['INFOPLIST_FILE'] = 'RNBoxInjected/Debug.plist'
debug['SWIFT_OBJC_BRIDGING_HEADER'] = 'RNBoxInjected/Bridge.h'
debug['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] =
  Array(debug.fetch('SWIFT_ACTIVE_COMPILATION_CONDITIONS', '$(inherited)')).flat_map { |value| value.to_s.split } + ['RNBOX_INJECTED']
release['EXCLUDED_SOURCE_FILE_NAMES'] = %w[$(inherited) RNBox_*.swift RNBox_*.m RNBox_*.mm]
project.save
