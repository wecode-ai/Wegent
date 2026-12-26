Pod::Spec.new do |s|
  s.name = 'WeworkTranscript'
  s.version = '0.1.0'
  s.summary = 'Streaming transcript decompression for Wework Mobile'
  s.license = { :type => 'Apache-2.0' }
  s.author = 'Wework contributors'
  s.homepage = 'https://github.com/wecode-ai/Wegent'
  s.source = { :git => 'https://github.com/wecode-ai/Wegent.git' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = 'common/*.{c,h}', 'ios/*.swift'
  s.public_header_files = 'common/WWTranscript.h'
  s.libraries = 'z'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
