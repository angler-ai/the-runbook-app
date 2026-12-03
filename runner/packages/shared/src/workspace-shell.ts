export const shellSetup = String.raw`
state=$1
runbook_initial_exports=$(compgen -e)
if [[ -f "$state" ]]; then source "$state"; fi
`;

export const foreground = shellSetup + String.raw`
save() {
  local result=$?
  (
    umask 077
    printf 'cd -- %q 2>/dev/null || cd /workspace || exit\n' "$PWD"
    while IFS= read -r name; do
      declaration=$(declare -p "$name" 2>/dev/null) || declaration=
      if [[ ! "$declaration" =~ ^declare\ -[^[:space:]]*x ]]; then
        printf 'unset -- %q\n' "$name"
      fi
    done <<< "$runbook_initial_exports"
    export -p
  ) > "$state.next" && /bin/mv -f -- "$state.next" "$state"
  return "$result"
}
trap save EXIT
eval "$2" </dev/null
`;
