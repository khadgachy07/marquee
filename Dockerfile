FROM nginx:1.27-alpine

ENV JELLYFIN_URL=http://host.docker.internal:8096 \
    MARQUEE_SERVER_URL=/jellyfin

COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY docker/40-marquee-config.sh /docker-entrypoint.d/40-marquee-config.sh
COPY web/ /usr/share/nginx/html/

RUN chmod +x /docker-entrypoint.d/40-marquee-config.sh \
 && rm -f /etc/nginx/conf.d/default.conf

EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1/ >/dev/null || exit 1
