FROM node:22-alpine
ENV NODE_ENV=production
ENV MCP_DATA_DIR=/data
WORKDIR /app
RUN mkdir -p /opt/pm2-global && cd /opt/pm2-global && npm init -y && npm pkg set overrides.semver=7.8.6 && npm install --save-exact pm2@7.1.4 && npm cache clean --force && ln -s /opt/pm2-global/node_modules/.bin/pm2* /usr/local/bin/
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY dist ./dist
COPY ecosystem.config.cjs ./
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 3000
CMD ["pm2-runtime", "ecosystem.config.cjs"]
