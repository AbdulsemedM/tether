// Bundles the agent into dist/bridge.js so it runs on plain `node`: no TypeScript compiler at
// startup and no tsx launcher process, which keeps it light on the PC.
// npm packages stay external (loaded from node_modules); the workspace protocol package is bundled.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const external = Object.keys(pkg.dependencies).filter((d) => !d.startsWith("@tether/"));

await build({
  entryPoints: [join(root, "src/bridge.ts")],
  outfile: join(root, "dist/bridge.js"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  external,
  sourcemap: true,
  logLevel: "warning",
  // config.ts finds .env, projects.json and data/ relative to its own file: from dist/ that is still one level up.
  // Some CommonJS deps (tweetnacl) call require(); give the ESM bundle one.
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
console.log("Built dist/bridge.js");
