FROM --platform=linux/amd64 node:22-alpine

WORKDIR /app

COPY container/server.mjs ./
COPY container/image-server.mjs ./

EXPOSE 8080 8081

CMD ["node", "server.mjs"]

