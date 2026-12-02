// A Rust workspace with a library member and a binary member.
export const rustWorkspace: Record<string, string> = {
  'Cargo.toml': '[workspace]\nmembers = ["core", "cli"]\nresolver = "2"\n',
  'core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
  'core/src/lib.rs': '',
  'cli/Cargo.toml': '[package]\nname = "cli"\nversion = "0.1.0"\n',
  'cli/src/main.rs': 'fn main() {}\n',
}
