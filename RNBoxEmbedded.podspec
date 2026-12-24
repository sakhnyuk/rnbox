require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))
Pod::Spec.new do |s|
  s.name = 'RNBoxEmbedded'
  s.version = package.fetch('version')
  s.summary = package.fetch('description')
  s.homepage = package.fetch('homepage')
  s.license = package.fetch('license')
  s.author = 'RNBox'
  s.source = { :git => 'https://github.com/sakhnyuk/rnbox.git', :tag => s.version.to_s }
  s.platform = :ios, min_ios_version_supported
  s.source_files = 'ios/RNBoxEmbedded.mm'
  s.preserve_paths = 'ios/*.inc'
  s.pod_target_xcconfig = { 'GCC_PREPROCESSOR_DEFINITIONS' => "$(inherited) RNBOX_VERSION=#{s.version}" }
  install_modules_dependencies(s)
end
