Pod::Spec.new do |s|
  s.name = "DaakShare"
  s.version = "0.1.0"
  s.summary = "Daak macOS outbound share sheet"
  s.license = "MIT"
  s.authors = "Daak"
  s.homepage = "https://darshit.dev/daak"
  s.platforms = { :osx => "11.0" }
  s.source = { :git => "https://github.com/darshit/daak.git" }
  s.source_files = "macos/**/*.{mm,h}"
  # makeThumbnail (RNShare.mm) calls ImageIO, AVFoundation, and CoreMedia.
  # An Objective-C++ file does not autolink a framework, so name them here.
  # pickMedia (RNShare.mm) calls PhotosUI and UniformTypeIdentifiers.
  s.frameworks = "AVFoundation", "CoreMedia", "ImageIO", "PhotosUI", "UniformTypeIdentifiers"
  s.dependency "React-Core"
end
