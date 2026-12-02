// A Go library with no cmd/ folder and no server framework.
export const goLibrary: Record<string, string> = {
  'go.mod': 'module example.com/lib\n\ngo 1.22.1\n',
  'lib.go': 'package lib\n',
}
