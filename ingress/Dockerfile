# Build from the repository root: docker build -f ingress/Dockerfile .
FROM caddy:2.11.9-alpine
COPY ingress/Caddyfile /etc/caddy/Caddyfile
COPY ingress/unavailable.html /srv/ingress/unavailable.html
COPY --chmod=0755 ingress/entrypoint.sh /usr/local/bin/entryway-ingress-entrypoint
# Caddy listens on 8080, so it needs no privileges; its data and config
# directories belong to the unprivileged user.
RUN adduser -S -u 10001 caddy \
    && mkdir -p /data/caddy /config/caddy \
    && chown -R caddy /data /config
ENV XDG_DATA_HOME=/data \
    XDG_CONFIG_HOME=/config
USER 10001
ENTRYPOINT ["/usr/local/bin/entryway-ingress-entrypoint"]
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
