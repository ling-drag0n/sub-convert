import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const modules = new Map();
const failures = [];
const slash = (value) => value.replaceAll("\\", "/");
const relative = (file) => slash(path.relative(root, file));
const codeExtension = /\.(?:mjs|jsx|js)$/;
const entryPoints = [
  "src/console-server.mjs",
  "web/src/main.jsx",
  "scripts/db-migrate.mjs",
  "scripts/admin-account.mjs",
  "scripts/import-legacy.mjs",
];
const entryLimits = new Map([
  ["src/console-server.mjs", 180],
  ["src/console/application.mjs", 350],
  ["web/src/AuthorizationConsole.jsx", 250],
  ["web/src/studio/workspace-controller.mjs", 250],
]);

async function collect(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await collect(file);
    else if (codeExtension.test(entry.name)) await collectModule(file);
  }
}

async function collectModule(file) {
  const source = await fs.readFile(file, "utf8");
  const ast = parse(source, { sourceType: "unambiguous", plugins: ["jsx"] });
  modules.set(file, {
    name: relative(file), source, ast, edges: [], imports: [], exports: new Set(), stars: [],
  });
}

function visit(node, callback) {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") callback(node);
  for (const [key, value] of Object.entries(node)) {
    if (["loc", "start", "end", "tokens", "comments"].includes(key)) continue;
    if (Array.isArray(value)) value.forEach((child) => visit(child, callback));
    else if (value && typeof value === "object") visit(value, callback);
  }
}

function fail(module, node, message) {
  failures.push(`${module.name}:${node?.loc?.start.line || 1} ${message}`);
}

async function resolveImport(importer, specifier) {
  const target = path.resolve(path.dirname(importer), specifier.split("?")[0]);
  for (const candidate of [target, ...[".mjs", ".js", ".jsx", "/index.mjs", "/index.js", "/index.jsx"].map((suffix) => `${target}${suffix}`)]) {
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    }
  }
  return null;
}

function declaredNames(declaration) {
  if (declaration?.id?.name) return [declaration.id.name];
  return (declaration?.declarations || []).flatMap(({ id }) => {
    const names = [];
    visit(id, (node) => { if (node.type === "Identifier") names.push(node.name); });
    return names;
  });
}

function isProductModule(name) {
  return name.startsWith("src/console/")
    || name.startsWith("web/src/") && !name.startsWith("web/src/vendor/");
}

function inspect(module) {
  const imports = [];
  visit(module.ast.program, (node) => {
    if (node.type === "ImportDeclaration") {
      imports.push({ node, specifier: node.source.value });
      if (module.name.startsWith("src/console/application/")
        && /^(?:node:)?fs(?:\/promises)?$/.test(node.source.value)) {
        fail(module, node, "应用用例不得直接操作文件系统；请通过文件、结果或仓库适配器执行");
      }
    } else if (["ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type) && node.source) {
      imports.push({ node, specifier: node.source.value });
      if (node.type === "ExportAllDeclaration" && !node.exported) module.stars.push(node.source.value);
    } else if (node.type === "ImportExpression" && node.source.type === "StringLiteral") {
      imports.push({ node, specifier: node.source.value });
    } else if (node.type === "CallExpression" && node.callee.type === "Import" && node.arguments[0]?.type === "StringLiteral") {
      imports.push({ node, specifier: node.arguments[0].value });
    } else if (node.type === "NewExpression" && node.callee.name === "URL"
      && node.arguments[0]?.type === "StringLiteral" && /\.mjs$/.test(node.arguments[0].value)
      && node.arguments[1]?.type === "MemberExpression"
      && node.arguments[1].object.type === "MetaProperty") {
      // Worker(new URL("./worker.mjs", import.meta.url)) 也是实际运行时模块依赖。
      imports.push({ node, specifier: node.arguments[0].value });
    }
    if (isProductModule(module.name) && (
      node.type === "CallExpression" && node.callee?.name === "eval"
      || node.type === "NewExpression" && ["Function", "Proxy"].includes(node.callee?.name)
    )) fail(module, node, "产品模块不得通过 eval、Function 或 Proxy 隐藏依赖");
  });
  for (const node of module.ast.program.body) {
    if (node.type === "ExportDefaultDeclaration") module.exports.add("default");
    if (node.type === "ExportNamedDeclaration") {
      declaredNames(node.declaration).forEach((name) => module.exports.add(name));
      node.specifiers.forEach(({ exported }) => module.exports.add(exported.name || exported.value));
    }
  }
  const limit = entryLimits.get(module.name);
  const lines = module.source.trimEnd().split(/\r?\n/).length;
  if (limit && lines > limit) fail(module, null, `组合入口仍有 ${lines} 行，超过 ${limit} 行预算`);
  return imports;
}

for (const directory of ["src", "shared", "web/src"]) await collect(path.join(root, directory));
for (const entry of entryPoints.filter((name) => name.startsWith("scripts/"))) {
  await collectModule(path.join(root, entry));
}
for (const [file, module] of modules) {
  for (const item of inspect(module)) {
    if (!item.specifier.startsWith(".")) continue;
    const target = await resolveImport(file, item.specifier);
    if (!target) {
      fail(module, item.node, `找不到本地依赖 ${item.specifier}`);
      continue;
    }
    if (modules.has(target)) {
      module.edges.push(target);
      module.imports.push({ ...item, target });
    }
  }
}

const visiting = new Set();
const visited = new Set();
function checkCycles(file, chain = []) {
  if (visiting.has(file)) {
    failures.push(`循环依赖：${[...chain.slice(chain.indexOf(file)), file].map(relative).join(" → ")}`);
    return;
  }
  if (visited.has(file)) return;
  visiting.add(file);
  for (const target of modules.get(file).edges) checkCycles(target, [...chain, file]);
  visiting.delete(file);
  visited.add(file);
}
for (const file of modules.keys()) checkCycles(file);

const reachable = new Set();
function markReachable(file) {
  if (reachable.has(file) || !modules.has(file)) return;
  reachable.add(file);
  modules.get(file).edges.forEach(markReachable);
}
for (const entry of entryPoints) markReachable(path.join(root, entry));
for (const [file, module] of modules) {
  if (isProductModule(module.name) && !reachable.has(file)) {
    fail(module, null, "新产品模块未接入实际入口；请完成接线或删除未使用实现");
  }
}

function exportedNames(file, seen = new Set()) {
  if (seen.has(file)) return new Set();
  seen.add(file);
  const module = modules.get(file);
  const names = new Set(module.exports);
  for (const star of module.stars) {
    const dependency = module.imports.find(({ specifier }) => specifier === star);
    if (dependency) exportedNames(dependency.target, seen).forEach((name) => {
      if (name !== "default") names.add(name);
    });
  }
  return names;
}
for (const module of modules.values()) {
  for (const { node, target } of module.imports) {
    if (module.name.startsWith("src/console/infrastructure/")
      && /^src\/console\/(?:application(?:\/|\.mjs)|http\/)/.test(relative(target))) {
      fail(module, node, `基础设施不得反向依赖应用或 HTTP：${relative(target)}`);
    }
    if (node.type !== "ImportDeclaration") continue;
    const names = exportedNames(target);
    for (const specifier of node.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier") continue;
      const name = specifier.type === "ImportDefaultSpecifier" ? "default" : specifier.imported.name || specifier.imported.value;
      if (!names.has(name)) fail(module, node, `${relative(target)} 没有导出 ${name}`);
    }
  }
}

function checkDomainBoundary(file, current = file, seen = new Set()) {
  if (seen.has(current)) return;
  seen.add(current);
  const module = modules.get(current);
  for (const dependency of module.imports) {
    const target = relative(dependency.target);
    const invalid = relative(file).startsWith("web/src/authorization-console/model/")
      ? /^web\/src\/(?:api|studio\/(?:api|controllers|views|core)|authorization-console\/(?:adapters|components|hooks))\//.test(target)
      : file.includes(`${path.sep}web${path.sep}`)
        ? /^web\/src\/(?:api|studio\/(?:api|controllers|views|core)|authorization-console)\//.test(target)
        : /^src\/console\/(?:application|infrastructure|http)\//.test(target);
    if (invalid) {
      failures.push(`${relative(file)} 的领域依赖经 ${module.name} 指向了副作用层 ${target}`);
    } else checkDomainBoundary(file, dependency.target, seen);
  }
}
for (const [file, module] of modules) {
  if (/^(?:src\/console|web\/src\/studio)\/domain\//.test(module.name)
    || module.name.startsWith("web/src/authorization-console/model/")) {
    checkDomainBoundary(file);
    for (const node of module.ast.program.body) {
      if (node.type === "ImportDeclaration" && (
        node.source.value.startsWith("node:") || ["react", "react-dom"].includes(node.source.value)
      )) fail(module, node, "领域规则不得直接依赖 Node I/O 或 React");
    }
    visit(module.ast.program, (node) => {
      if (node.type === "MemberExpression"
        && ["document", "window", "localStorage", "sessionStorage"].includes(node.object?.name)) {
        fail(module, node, "领域规则不得直接操作浏览器资源");
      }
      if (node.type === "CallExpression" && (
        ["fetch", "setTimeout", "setInterval"].includes(node.callee?.name)
        || node.callee?.object?.name === "globalThis"
          && ["fetch", "setTimeout", "setInterval"].includes(node.callee.property?.name)
      )) fail(module, node, "领域规则不得发起网络请求或创建计时器");
    });
  }
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  for (const [entry] of entryLimits) assert.ok([...modules.values()].some(({ name }) => name === entry));
  const summary = {
    status: "passed",
    modules: modules.size,
    localDependencies: [...modules.values()].reduce((count, { edges }) => count + edges.length, 0),
    entries: Object.fromEntries([...modules.values()]
      .filter(({ name }) => entryLimits.has(name))
      .map(({ name, source }) => [name, source.trimEnd().split(/\r?\n/).length])),
    cycles: 0,
    unresolvedImports: 0,
    invalidNamedImports: 0,
    domainBoundaryViolations: 0,
    unreachableProductModules: 0,
  };
  if (process.argv.includes("--write-evidence")) {
    const evidence = {
      ...summary,
      generatedAt: new Date().toISOString(),
      entryPoints,
      moduleGraph: [...modules.entries()].map(([file, module]) => ({
        file: module.name,
        lines: module.source.trimEnd().split(/\r?\n/).length,
        reachable: reachable.has(file),
        dependencies: [...new Set(module.edges.map(relative))].sort(),
        exports: [...module.exports].sort(),
      })).sort((left, right) => left.file.localeCompare(right.file)),
    };
    await fs.writeFile(path.join(root, "docs", "module-graph.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  }
  console.log(JSON.stringify(summary, null, 2));
}
