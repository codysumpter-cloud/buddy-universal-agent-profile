import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const compiler = path.join(root, "node_modules/typescript/bin/tsc");
// These source-owned file: dependencies need declarations before the ACP build.
// Reuse this package's locked toolchain; no install hooks or platform automation run.
for (const name of ["buap-knowledge-vault", "buap-apple-notes-reminders", "buap-hatch-pet"]) {
  execFileSync(process.execPath, [compiler, "-p", path.resolve(root, "..", name, "tsconfig.json"), "--typeRoots", path.join(root, "node_modules/@types")], { stdio: "inherit" });
}
