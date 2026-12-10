FROM node:22.16.0-bookworm-slim
WORKDIR /ui
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build
CMD ["npm","exec","--","vite","preview","--host","0.0.0.0","--port","5173","--strictPort"]
