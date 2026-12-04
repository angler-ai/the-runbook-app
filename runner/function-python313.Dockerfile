FROM python:3.13-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3
RUN python3 -m pip uninstall --yes pip && groupadd --gid 10001 runbook \
 && useradd --uid 10001 --gid 10001 --no-create-home runbook
LABEL runbook.function.profile="python@3.13" runbook.function.release="3.13.18" runbook.function.protocol="1"
USER 10001:10001
