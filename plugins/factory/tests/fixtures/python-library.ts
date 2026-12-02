// A Python library with pip requirements and no framework.
export const pythonLibrary: Record<string, string> = {
  'requirements.txt': 'requests==2.32.0\n',
  'setup.py': 'from setuptools import setup\nsetup()\n',
}
