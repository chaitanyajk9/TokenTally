# ClaudeWatch server. No npm dependencies: the image is Node plus our files.
#   docker run -d -p 3000:3000 -v tokentally:/data ghcr.io/<owner>/tokentally-server
# Then open the dashboard and set the admin password (setup code: docker logs).
FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    TT_DB=/data/tokentally.db \
    TT_BACKUP_DIR=/data/backups \
    TT_UPDATES_DIR=/data/updates

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# The node image's unprivileged user owns the data volume.
RUN mkdir -p /data/backups /data/updates && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.mjs"]
