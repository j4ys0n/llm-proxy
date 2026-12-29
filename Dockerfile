FROM node:24-bookworm AS build
WORKDIR /app
COPY package.json yarn.lock ./
COPY frontend/package.json frontend/yarn.lock ./frontend/
RUN yarn install --frozen-lockfile && yarn --cwd frontend install --frozen-lockfile
COPY src ./src
COPY tsconfig.json ./
COPY frontend ./frontend
RUN yarn build

FROM node:24-bookworm
RUN apt-get update && apt-get install -y nginx certbot python3-certbot-dns-cloudflare && \
    rm /etc/nginx/sites-enabled/default && mkdir -p /etc/nginx/conf.d /etc/letsencrypt /app/data
WORKDIR /app
COPY package.json yarn.lock ./
RUN yarn install --production --frozen-lockfile
COPY --from=build /app/dist ./dist
COPY nginx.conf /etc/nginx/nginx.conf
ENV BIND_HOST=0.0.0.0
EXPOSE 8080 443
CMD ["node","dist/index.js"]
