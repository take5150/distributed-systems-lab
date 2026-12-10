import { defineConfig } from "vite";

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
