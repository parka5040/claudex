# claudex — native GPT agents for Claude Code
SHELL := /bin/bash
.DEFAULT_GOAL := check

.PHONY: check release-check helper-test cli-test install-test plugin-check install uninstall dist clean

check: helper-test cli-test install-test plugin-check

release-check:
	+$(MAKE) CLAUDEX_RELEASE_CHECK=1 check

# Inspect each suite's own output, never another target's output under make -j.
define suite
	@output=$$( ( set -e; $(1) ) 2>&1); rc=$$?; \
	if [[ -n "$$output" ]]; then printf '%s\n' "$$output"; fi; \
	if (( rc )); then exit "$$rc"; fi; \
	if [[ "$(CLAUDEX_RELEASE_CHECK)" == 1 ]] && \
	   grep -qiE '^[[:space:]]*(UNVERIFIED|\(?SKIP(PED)?([):[:space:]]|$$)|[1-9][0-9]* (tests? )?skip(ped)?([[:space:]]|$$))|[(,][[:space:]]*skipped=[1-9]' <<< "$$output"; then \
		printf 'release-check: %s was not fully verified\n' '$@' >&2; exit 1; \
	fi
endef

helper-test:
	$(call suite,printf '== OpenAI helper\n'; python3 tests/openai/helper_test.py)

cli-test:
	$(call suite,for test in policy sandbox front e2e makefile; do printf '== CLI: %s\n' "$$test"; bash "tests/cli/$${test}_test.sh"; done)

install-test:
	$(call suite,printf '== installer\n'; bash tests/install/bootstrap_test.sh)

define plugin-tests
printf '== plugin\n'; failed=0; \
if command -v claude >/dev/null 2>&1; then \
	export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1; \
	claude plugin validate plugin || failed=1; \
	if output=$$(claude plugin test plugin 2>&1); then printf '%s\n' "$$output"; \
	else case "$$output" in \
		*'hooks modules are turned off in this process'*) printf '%s\n' 'UNVERIFIED: plugin tests skipped (Claude Code hooks modules are switched off for this account/process)' ;; \
		*) printf '%s\n' "$$output"; failed=1 ;; \
	esac; fi; \
	bash tests/cli/mod_footprint_test.sh || failed=1; \
else printf 'UNVERIFIED: plugin validation, runtime tests and hook footprint skipped (claude not found)\n'; fi; \
if command -v deno >/dev/null 2>&1; then \
	types=$$MOD_TYPES; \
	if [[ -z "$$types" && -f .cache/mods-api/claude-code.d.ts ]]; then types=.cache/mods-api/claude-code.d.ts; fi; \
	bundled=false; \
	if [[ -z "$$types" && -f plugin/.claude-plugin/types/claude-code/index.d.ts && -f plugin/.claude-plugin/types/claude-code-tools/index.d.ts ]]; then bundled=true; fi; \
	if [[ "$$bundled" == false && ! -f "$$types" ]]; then printf 'UNVERIFIED: plugin type check skipped (no API declarations; set MOD_TYPES)\n'; \
	else \
		tmp=$$(mktemp -d "$${TMPDIR:-/tmp}/claudex-mod-imports.XXXXXX"); \
		[[ -n "$$tmp" && -d "$$tmp" ]]; \
		trap 'rm -rf -- "$$tmp"' EXIT; \
		if [[ "$$bundled" == true ]]; then \
			types="$$tmp/claude-code.d.ts"; \
			cat plugin/.claude-plugin/types/claude-code/index.d.ts plugin/.claude-plugin/types/claude-code-tools/index.d.ts > "$$types"; \
		fi; \
		map="$$tmp/imports.json"; \
		jq -n --arg path "file://$$(realpath -- "$$types")" '{imports:{"claude-code":$$path}}' > "$$map"; \
		DENO_DIR="$$tmp/deno" deno check --cached-only --config tests/mod/deno.json --import-map "$$map" plugin/hooks/*.ts plugin/hooks/*.tsx plugin/tests/* || failed=1; \
	fi; \
else printf 'UNVERIFIED: plugin type check skipped (deno not found)\n'; fi; \
exit "$$failed"
endef

export MOD_TYPES
plugin-check:
	$(call suite,$(plugin-tests))

PREFIX ?= $(HOME)/.local
export PREFIX
install:
	bash ./install.sh

uninstall:
	bash ./install.sh --uninstall

VERSION = $(shell jq -r .version plugin/.claude-plugin/plugin.json)
DIST = claudex-$(VERSION)

dist:
	@set -eo pipefail; [[ "$(VERSION)" =~ ^[0-9]+\.[0-9]+\.[0-9]+$$ ]]; mkdir -p dist; \
	git ls-files --deduplicate -co --exclude-standard -z | \
	while IFS= read -r -d '' path; do if [[ -f "$$path" || -L "$$path" ]]; then printf '%s\0' "$$path"; fi; done | \
	tar -czf "dist/$(DIST).tar.gz" --transform='s|^|$(DIST)/|S' --no-recursion --null -T -; \
	printf 'wrote dist/%s.tar.gz\n' '$(DIST)'

clean:
	rm -f -- dist/claudex-*.tar.gz
	@rmdir dist 2>/dev/null || true
