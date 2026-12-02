// A Go HTTP server with chi, a cmd/ entry point, a toolchain line, and a vendored module.
export const goServer: Record<string, string> = {
  'go.mod': 'module example.com/api\n\ngo 1.23\n\ntoolchain go1.23.4\n\nrequire github.com/go-chi/chi/v5 v5.1.0\n',
  'go.sum': '',
  '.golangci.yml': 'version: "2"\n',
  'cmd/api/main.go': 'package main\n',
  'vendor/acme/lib/go.mod': 'module acme/lib\n',
}
