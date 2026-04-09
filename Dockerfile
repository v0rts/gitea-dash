FROM node:22-alpine AS build
RUN apk add --no-cache python3 make g++
WORKDIR /build
RUN npm init -y && npm install better-sqlite3@12.8.0

FROM node:22-alpine
WORKDIR /app
COPY --from=build /build/node_modules ./node_modules
COPY gitea-dash.js .
RUN mkdir -p /app/data
EXPOSE 4242
CMD ["node", "gitea-dash.js"]
