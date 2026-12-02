# This repo's own Makefile (the family Makefile contract retired 2026-11-24). Its tests are node:test files, so
# `test` runs `npm test` -- the same command the forge's base part runs (pyproject [tool.lab_commons.tests]); `verify` adds
# `check`, the drift gate on this host's live harness config.
.DEFAULT_GOAL := all

.PHONY: all check clean install install-dev test test-parallel verify

all: verify

clean:
	rm -rf output node_modules

install:
	npm install

install-dev: install
	uv sync --all-groups
	uv run python -m dev_lab.dev.hook_install --install

test:
	npm test

# node --test already runs its files in parallel processes.
test-parallel: test

# The drift gate: this host's live harness config (~/.codex/config.toml, ~/.codex/hooks.json managed groups) must
# equal its render (setup.js --check writes nothing; it prints what a setup run would change). A machine with no
# live Codex config -- the forge -- has nothing to compare and passes.
check:
	node scripts/setup/setup.js --check

verify: test check
