// A Python FastAPI server with uv, a pinned version, requires-python, and a virtualenv folder.
export const pythonFastapi: Record<string, string> = {
  'pyproject.toml': '[project]\nname = "api"\nrequires-python = ">=3.12"\ndependencies = ["fastapi>=0.110", "uvicorn"]\n',
  'uv.lock': '',
  '.python-version': '3.12.4\n',
  'app/main.py': 'app = None\n',
  '.venv/lib/pyproject.toml': '[project]\nname = "x"\n',
}
