import { defineConfig } from "vite";

// ブラウザは画面と同じホストへ /api でアクセスする。Vite が Compose 内の FastAPI へ転送する。
// /api/ws も同じ経路で転送するため、WebSocket の接続切替を許可する。
const target = "http://api-gateway:8000";
const proxy = Object.fromEntries(
  ["/graphql", "/api", "/docs", "/openapi.json", "/swagger-assets"].map(
    (path) => [path, target],
  ),
);
export default defineConfig({
  server: { proxy: { "/api/ws": { target, ws: true }, ...proxy } },
  preview: {
    proxy: { "/api/ws": { target, ws: true }, ...proxy },
    allowedHosts: ["frontend"],
  },
});
