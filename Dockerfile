FROM node:24-bookworm AS build
WORKDIR /app
COPY package.json yarn.lock ./
COPY frontend/package.json frontend/yarn.lock ./frontend/
RUN yarn install --frozen-lockfile && yarn --cwd frontend install --frozen-lockfile
COPY src ./src
COPY tsconfig.json ./
COPY frontend ./frontend
RUN yarn build

FROM node:24-bookworm AS dependencies
WORKDIR /app
COPY package.json yarn.lock ./
RUN yarn install --production --frozen-lockfile

# External reverse proxy only. Retain Bullseye's glibc for older container
# runtimes, but take the Node binary from the current Node 24 build stage.
FROM node:24-bullseye-slim@sha256:f7818cba7c85740e6f9dd31553636131d01e9992fb7d112b9b0893afd884d1d6 AS bullseye
WORKDIR /app
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
ENV BIND_HOST=0.0.0.0 START_NGINX=false
EXPOSE 8080
CMD ["node","dist/index.js"]

FROM node:24-bookworm AS standard
RUN apt-get update && apt-get install -y nginx certbot python3-certbot-dns-cloudflare && \
    rm /etc/nginx/sites-enabled/default && mkdir -p /etc/nginx/conf.d /etc/letsencrypt /app/data
WORKDIR /app
COPY package.json ./
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY nginx.conf /etc/nginx/nginx.conf
ENV BIND_HOST=0.0.0.0
EXPOSE 8080 443
CMD ["node","dist/index.js"]
