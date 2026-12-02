// A Swift package with a pinned Swift version and a build folder that holds a copy of the manifest.
export const swiftPackage: Record<string, string> = {
  'Package.swift': '// swift-tools-version: 6.0\nimport PackageDescription\n\nlet package = Package(name: "Kit")\n',
  '.swift-version': '6.0.2\n',
  'Sources/Kit/Kit.swift': '',
  'Tests/KitTests/KitTests.swift': '',
  '.build/checkouts/dep/Package.swift': '// swift-tools-version:5.9\n',
}
