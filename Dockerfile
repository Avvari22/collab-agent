# Runs the team room (and the code the team writes) inside a container, isolated from your files.
FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ENV PORT=3000
EXPOSE 3000
CMD ["npx", "tsx", "src/server.ts"]
