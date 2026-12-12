import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const node = process.execPath;
const children = [
  spawn(node, ["scripts/baby-care-data-server.mjs"], { cwd: root, stdio: "inherit" }),
  spawn(node, ["node_modules/vite/bin/vite.js", "--host", "0.0.0.0"], { cwd: root, stdio: "inherit" }),
];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  setTimeout(() => process.exit(code), 100);
}
// Vite is the foreground service. If a data server is already running (for
// example after a restart), keep Vite alive and let it use that server.
children[1].on("exit", (code) => {
  if (!stopping) stop(code ?? 0);
});
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
