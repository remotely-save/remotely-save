import fs from "fs";
import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";

const require = createRequire(import.meta.url);
const Mocha = require("mocha");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../..");

function collectTestFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) {
    return results;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results.sort();
}

const mocha = new Mocha({
  timeout: 60000,
});

const files = [
  ...collectTestFiles(path.join(repoRoot, "tests")),
  ...collectTestFiles(path.join(repoRoot, "pro", "tests")),
];

for (const file of files) {
  mocha.addFile(file);
}

mocha.run((failures) => {
  process.exit(failures ? 1 : 0);
});
