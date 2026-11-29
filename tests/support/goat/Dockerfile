# Test-only builds of pinned goat. The default target exports the patched
# incoming client (goat); --target stock exports the unmodified client (goat-stock).
# Nothing of the goat tree is vendored. See docs/reuse-assessment.md.
FROM golang:1.27.3-alpine AS source
RUN apk add --no-cache git
ARG GOAT_COMMIT=f6a214a184a206241ace7adbb88b43c620e4ff61
WORKDIR /src
RUN git init -q . \
 && git fetch -q --depth 1 https://github.com/bluesky-social/goat.git "$GOAT_COMMIT" \
 && git checkout -q FETCH_HEAD \
 && test "$(git rev-parse HEAD)" = "$GOAT_COMMIT"

FROM source AS stock-build
RUN test "$(git rev-parse HEAD^{tree})" = 06a4c9bfb3f5977abf012f0c427ccee95ddf0889 \
 && test -z "$(git status --porcelain --untracked-files=all)" \
 && CGO_ENABLED=0 go build -buildvcs=true -trimpath -o /out/goat-stock . \
 && go version -m /out/goat-stock > /tmp/goat-stock.buildinfo \
 && grep -q "vcs.revision=$GOAT_COMMIT$" /tmp/goat-stock.buildinfo \
 && grep -q 'vcs.modified=false$' /tmp/goat-stock.buildinfo

FROM scratch AS stock
USER 65534:65534
COPY --from=stock-build /out/goat-stock /goat-stock

FROM source AS build
COPY entryway-incoming.patch /tmp/entryway-incoming.patch
RUN git apply --check /tmp/entryway-incoming.patch && git apply /tmp/entryway-incoming.patch
RUN CGO_ENABLED=0 go build -trimpath -o /out/goat .
# Without --arrival-code the stock path must refuse the Entryway-only flags.
RUN if out=$(/out/goat account migrate --pds-host https://pds.invalid --new-handle h.invalid --plc-token t --new-password p --handoff /none 2>&1); then exit 1; fi; \
    echo "$out" | grep -q -- "--handoff requires --arrival-code"

FROM scratch
USER 65534:65534
COPY --from=build /out/goat /goat
