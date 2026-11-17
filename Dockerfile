# =========================================================================
# Local AI Companion — avatar v0.1
# Static frontend host. Node 20 slim: small image, no build step needed
# (the frontend is dependency-free vanilla ES5).
# =========================================================================

FROM node:20-slim

ENV NODE_ENV=production \
    PORT=8090

WORKDIR /app

# Only what the runtime needs — package files are present for metadata.
COPY package.json server.js ./
COPY public ./public

# Run as the non-root user provided by the base image.
USER node

EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:' + (process.env.PORT || 8090) + '/healthz', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "server.js"]
