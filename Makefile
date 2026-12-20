RATTLE ?= $(HOME)/.cache/testpigeon/rattle-fork
REV := 3237c1496bb7566637d2bacf51c67d8c984d4e56
ANTT ?= $(RATTLE)/rattle/build/cargo/release/antt
JOBS ?= 12

.PHONY: test compare reference demo export
test:
	node --test rattle/tests/stage.test.ts

# Inspect the PR and local edits separately, so a local undo cannot hide a commit.
.PHONY: check-pr check-rules
check-pr check-rules:
	@set -eu; \
	case "$${BASE:-}" in ''|-*) echo "Supply BASE=<target branch>" >&2; exit 1 ;; esac; \
	base=$$(git merge-base HEAD "$$BASE"); \
	if test "$@" = check-pr; then \
	  set -- rattle/rules rattle/tests; \
	else \
	  set -- . ':!rattle/rules' ':!rattle/tests' ':!*.md' ':!src/spec.ts' ':!src/portable.ts' ':!native/linux-x64/core'; \
	fi; \
	git diff --exit-code --name-only --no-renames "$$base" HEAD -- "$$@"; \
	git diff --exit-code --name-only --no-renames --cached HEAD -- "$$@"; \
	git diff --exit-code --name-only --no-renames HEAD -- "$$@"; \
	extra=$$(git ls-files --others --exclude-standard -- "$$@"); \
	if test -n "$$extra"; then echo "$$extra" >&2; exit 1; fi; \
	echo "$@ against $$BASE passed"

compare: build/core
	node --test rattle/tests/compare.test.ts

demo: build/core
	node src/demo.ts

reference: build/core
	MSQA_OFFLINE=1 node --test rattle/tests/original.test.ts

export: build/core
	node rattle/export.mjs

build/rattle/main.rt src/spec.ts &: rattle/generate.mjs rattle/rules $(wildcard rattle/rules/*.rt) rattle/src/streams.rt rattle/src/api.rt rattle/src/worker.rt
	node rattle/generate.mjs

# Stage 0 resumes partially built crates. Never reuse its work directory after a source edit.
build/core: build/rattle/main.rt rattle/crates Makefile $(ANTT)
	test "$$(git -C "$(RATTLE)" rev-parse HEAD)" = "$(REV)"
	git -C "$(RATTLE)" diff --quiet HEAD --
	mkdir -p build "$(RATTLE)/rattle/build"
	work=$$(mktemp -d "$(CURDIR)/build/work.XXXXXXXX") && \
	bwrap --unshare-all --die-with-parent --clearenv \
	  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
	  --dev /dev --proc /proc --tmpfs /tmp --setenv HOME /tmp --setenv PATH /usr/bin:/bin \
	  --ro-bind "$(RATTLE)" /upstream --bind "$(RATTLE)/rattle/build" /upstream/rattle/build \
	  --ro-bind "$(ANTT)" /antt --setenv ANTT /antt --setenv ANTT_CACHE_DIR /upstream/rattle/build/antt-cache \
	  --ro-bind "$(CURDIR)/rattle/crates" /app/crates --ro-bind "$(CURDIR)/build/rattle" /app/src \
	  --bind "$$work" /work --setenv WORK /work \
	  --setenv JOBS "$(JOBS)" --chdir /upstream/rattle \
	  reference/stage0/stage0.sh --unproved /app/crates /work/stage && \
	! grep -Eq '^skipped [0-9]+ pigeon::' "$$work/skipped" && \
	! grep -q '^pigeon::' "$$work/uncompiled" && \
	install -m 755 "$$work/stage" "$@"
