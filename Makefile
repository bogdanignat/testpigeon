RATTLE ?= $(HOME)/.cache/testpigeon/rattle
REV := 3237c1496bb7566637d2bacf51c67d8c984d4e56
ANTT ?= $(RATTLE)/rattle/build/cargo/release/antt
JOBS ?= 12

.PHONY: test compare reference demo
test:
	node --test test/stage.test.ts

compare: build/stage
	node --test test/compare.test.ts

demo: build/stage
	node src/demo.ts

reference: build/stage
	MSQA_OFFLINE=1 node --test test/original.test.ts

# Stage 0 resumes partially built crates. Never reuse its work directory after a source edit.
build/stage: rattle/src/main.rt rattle/crates Makefile $(ANTT)
	test "$$(git -C "$(RATTLE)" rev-parse HEAD)" = "$(REV)"
	git -C "$(RATTLE)" diff --quiet HEAD --
	mkdir -p build "$(RATTLE)/rattle/build"
	work=$$(mktemp -d "$(CURDIR)/build/work.XXXXXXXX") && \
	bwrap --unshare-all --die-with-parent --clearenv \
	  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
	  --dev /dev --proc /proc --tmpfs /tmp --setenv HOME /tmp --setenv PATH /usr/bin:/bin \
	  --ro-bind "$(RATTLE)" /upstream --bind "$(RATTLE)/rattle/build" /upstream/rattle/build \
	  --ro-bind "$(ANTT)" /antt --setenv ANTT /antt --setenv ANTT_CACHE_DIR /upstream/rattle/build/antt-cache \
	  --ro-bind "$(CURDIR)/rattle" /app --bind "$$work" /work --setenv WORK /work \
	  --setenv JOBS "$(JOBS)" --chdir /upstream/rattle \
	  reference/stage0/stage0.sh --unproved /app/crates /work/stage && \
	! grep -Eq '^skipped [0-9]+ pigeon::' "$$work/skipped" && \
	! grep -q '^pigeon::' "$$work/uncompiled" && \
	install -m 755 "$$work/stage" "$@"
