import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import babel from "@babel/core";
import typescriptPreset from "@babel/preset-typescript";
import solidPreset from "babel-preset-solid";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");

async function walk(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(file)));
    else files.push(file);
  }
  return files;
}

const files = (await walk(dist)).filter((file) => file.endsWith(".jsx"));
if (!files.length) {
  throw new Error(`No JSX sources found under ${dist}; tsc did not emit the TUI sources`);
}
for (const sourcePath of files) {
  const source = await fs.readFile(sourcePath, "utf8");
  const transformed = await babel.transformAsync(source, {
    filename: sourcePath,
    configFile: false,
    babelrc: false,
    presets: [
      [solidPreset, { moduleName: "@opentui/solid", generate: "universal" }],
      [typescriptPreset]
    ]
  });

  if (!transformed?.code) {
    throw new Error(`Babel transform returned empty output for ${sourcePath}`);
  }

  const outputPath = sourcePath.slice(0, -".jsx".length) + ".js";
  await fs.writeFile(outputPath, `${transformed.code}\n`);
  await fs.rm(sourcePath, { force: true });
  await fs.rm(`${sourcePath}.map`, { force: true });
  await fs.rm(`${outputPath}.map`, { force: true });
}

const remaining = await walk(dist);
if (remaining.some((file) => file.endsWith(".jsx"))) {
  throw new Error(`Uncompiled JSX remains under ${dist}`);
}
for (const file of remaining.filter((entry) => entry.endsWith(".map"))) {
  await fs.rm(file, { force: true });
}
for (const required of ["tui.js", "tui.d.ts"]) {
  try {
    await fs.access(path.join(dist, required));
  } catch {
    throw new Error(`Missing expected build artifact: ${required}`);
  }
}
