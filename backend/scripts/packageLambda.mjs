import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, "..");
const distDir = path.join(backendRoot, "dist");
const nodeModulesDir = path.join(backendRoot, "node_modules");
const outDir = path.join(backendRoot, "dist-lambda");

const REQUIRED_HANDLERS = [
  "handlers/cognito/preSignUp.js",
  "handlers/cognito/defineAuthChallenge.js",
  "handlers/cognito/createAuthChallenge.js",
  "handlers/cognito/verifyAuthChallenge.js",
  "handlers/restRouter.js",
  "handlers/websocket.js",
  "handlers/reportCleanup.js",
  "handlers/paymentRecovery.js",
  "handlers/notificationRecovery.js",
];

function copyCompiledRuntimeFiles(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyCompiledRuntimeFiles(srcPath, destPath);
      continue;
    }
    if (entry.name.endsWith(".js") || entry.name.endsWith(".js.map")) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function listProductionPackageDirs() {
  const stdout =
    process.platform === "win32"
      ? execFileSync(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", "npm ls --omit=dev --all --parseable"],
          {
            cwd: backendRoot,
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
          }
        )
      : execFileSync("npm", ["ls", "--omit=dev", "--all", "--parseable"], {
          cwd: backendRoot,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });

  const uniqueDirs = new Set();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const resolved = path.resolve(line);
    if (resolved === backendRoot) continue;
    if (fs.existsSync(resolved)) {
      uniqueDirs.add(resolved);
    }
  }
  return Array.from(uniqueDirs);
}

function copyProductionDependencies(pkgDirs) {
  const targetModulesRoot = path.join(outDir, "node_modules");
  fs.mkdirSync(targetModulesRoot, { recursive: true });

  for (const pkgDir of pkgDirs) {
    const relFromLocalModules = path.relative(nodeModulesDir, pkgDir);
    if (relFromLocalModules.startsWith("..")) {
      throw new Error(
        `Unexpected hoisted dependency outside backend/node_modules: ${pkgDir}`
      );
    }
    const destPkgDir = path.join(targetModulesRoot, relFromLocalModules);
    fs.mkdirSync(path.dirname(destPkgDir), { recursive: true });
    fs.cpSync(pkgDir, destPkgDir, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        if (src === pkgDir) return true;
        return path.basename(src) !== "node_modules";
      },
    });
  }
}

async function verifyBundledHandlers() {
  for (const relHandlerPath of REQUIRED_HANDLERS) {
    const fullPath = path.join(outDir, relHandlerPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing packaged Lambda handler: ${fullPath}`);
    }
    const mod = await import(pathToFileURL(fullPath).href);
    if (typeof mod.handler !== "function") {
      throw new Error(`Packaged Lambda handler missing export 'handler': ${relHandlerPath}`);
    }
  }
}

async function main() {
  if (!fs.existsSync(distDir)) {
    throw new Error("Compiled backend/dist directory not found. Run 'npm run build' first.");
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  copyCompiledRuntimeFiles(distDir, outDir);

  fs.writeFileSync(
    path.join(outDir, "package.json"),
    `${JSON.stringify(
      {
        name: "doctor-appointment-backend-lambda",
        version: "0.1.0",
        private: true,
        type: "module",
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const prodPackages = listProductionPackageDirs();
  copyProductionDependencies(prodPackages);
  await verifyBundledHandlers();

  console.log(
    `Packaged ${REQUIRED_HANDLERS.length} Lambda handlers and ${prodPackages.length} production dependencies into ${path.relative(backendRoot, outDir)}/.`
  );
}

main().catch((err) => {
  console.error("Failed to package Lambda bundle:", err);
  process.exit(1);
});
