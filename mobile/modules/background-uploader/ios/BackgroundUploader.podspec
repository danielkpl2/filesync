Pod::Spec.new do |s|
  s.name           = 'BackgroundUploader'
  s.version        = '0.1.0'
  s.summary        = 'Background multipart part uploads via URLSession'
  s.description    = 'Native transfer executor for FileSync: uploads S3 multipart parts with a background URLSession.'
  s.license        = 'MIT'
  s.author         = 'Daniel Kasprowicz'
  s.homepage       = 'https://github.com/danielkpl2/filesync'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,swift}"
end
