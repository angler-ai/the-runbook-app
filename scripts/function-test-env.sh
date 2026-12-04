#!/usr/bin/env bash
# Source from the check harness. Keep any explicit validator paths supplied
# by the caller and discover matching interpreters on PATH for local tests.
function_test_interpreter() {
  local variable="$1" version_prefix="$2" candidate path version
  shift 2
  if [ -n "${!variable:-}" ]; then
    return
  fi
  for candidate in "$@"; do
    path=$(command -v "$candidate") || continue
    [[ "$path" = /* && -x "$path" ]] || continue
    version=$("$path" --version 2>&1) || continue
    if [[ "$version" = "$version_prefix"* ]]; then
      export "$variable=$path"
      return
    fi
  done
  echo "    $variable unset: no matching interpreter found on PATH (${version_prefix}x)"
}

function_test_interpreter RUNBOOK_FUNCTION_PYTHON312 'Python 3.12.' python3.12 python3
function_test_interpreter RUNBOOK_FUNCTION_PYTHON313 'Python 3.13.' python3.13 python3
function_test_interpreter RUNBOOK_FUNCTION_NODE26 'v26.' node26 node
unset -f function_test_interpreter
