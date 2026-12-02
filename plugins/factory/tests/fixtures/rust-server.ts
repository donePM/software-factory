// A Rust axum server with a pinned toolchain, a rust-version, a deny.toml, and a build folder.
export const rustServer: Record<string, string> = {
  'Cargo.toml': '[package]\nname = "api"\nversion = "0.1.0"\nedition = "2021"\nrust-version = "1.80"\n\n[dependencies]\naxum = "0.7"\n',
  'Cargo.lock': '',
  'rust-toolchain.toml': '[toolchain]\nchannel = "1.82.0"\n',
  'deny.toml': '',
  'src/main.rs': 'fn main() {}\n',
  'target/debug/build/x/Cargo.toml': '[package]\nname = "x"\n',
}
