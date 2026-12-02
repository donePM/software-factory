// A macOS app: a workspace next to its project, a local package, and the workspace inside the project.
export const swiftApp: Record<string, string> = {
  'Notes.xcworkspace/contents.xcworkspacedata': '<Workspace/>\n',
  'Notes.xcodeproj/project.pbxproj': '// !$*UTF8*$!\n',
  'Notes.xcodeproj/project.xcworkspace/contents.xcworkspacedata': '<Workspace/>\n',
  'Notes/NotesApp.swift': 'import SwiftUI\n',
  'Packages/Store/Package.swift': '// swift-tools-version:5.10\n',
}
