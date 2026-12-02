// One file for each task runner: step targets, a target with no step name, and a line that must not match.
export const justfile: Record<string, string> = {
  justfile: 'typecheck := "tsc"\n\nlint:\n  eslint .\n\n@test arg:\n  echo test {{arg}}\n\nrelease:\n  echo release\n',
}

export const taskfile: Record<string, string> = {
  'Taskfile.yml': "version: '3'\n\nvars:\n  typecheck: tsc\n\ntasks:\n  lint:\n    cmds:\n      - eslint .\n  test:\n    cmds:\n      - echo test\n  release:\n    cmds:\n      - echo release\n",
}

export const miseToml: Record<string, string> = {
  'mise.toml': '[env]\ntypecheck = "tsc"\n\n[tasks.lint]\nrun = "eslint ."\n\n[tasks]\ntest = "echo test"\nrelease = "echo release"\n',
}
