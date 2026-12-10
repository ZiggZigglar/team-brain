# Hosted brain MCP server. Build from the team-brain folder (the server also uses mcp/src and
# the config checks in template/tools/lib):
#   docker build -f mcp/server/Dockerfile -t team-brain-mcp .
#   docker run --env-file brain-mcp.env -p 8080:8080 team-brain-mcp
FROM node:24-alpine
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY mcp/server/package.json mcp/server/package-lock.json mcp/server/
RUN cd mcp/server && npm ci --omit=dev && npm cache clean --force
COPY template/tools/lib/config.mjs template/tools/lib/dates.mjs template/tools/lib/
COPY mcp/src/ mcp/src/
COPY mcp/server/src/ mcp/server/src/
USER node
WORKDIR /app/mcp/server
EXPOSE 8080
CMD ["node", "src/server.ts"]
