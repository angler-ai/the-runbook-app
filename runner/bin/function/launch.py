"""Trusted isolated Python entry point."""
import runpy
import sys

sys.path.insert(0, "/runbook-trusted/function")
sys.argv[:] = ["/runbook-source/function.py"]
runpy.run_path(sys.argv[0], run_name="__main__")
