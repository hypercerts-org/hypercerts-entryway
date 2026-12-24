import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve, relative, sep } from "node:path";
import ts from "typescript6";
import { parse } from "svelte/compiler";
import { pathToFileURL } from "node:url";

const normalize = (value) => value.split(sep).join("/");
const canonicalPath = (value) =>
  existsSync(value) ? realpathSync(value) : resolve(value);
function referencesIn(source, filename) {
  if (filename.endsWith(".svelte")) {
    const component = parse(source, { modern: true });
    const references = [];
    for (const script of [component.instance, component.module]) {
      if (script)
        references.push(
          ...referencesIn(
            source.slice(script.content.start, script.content.end),
            `${filename}.ts`,
          ),
        );
    }
    const visitTemplate = (node) => {
      if (!node || typeof node !== "object") return;
      if (
        node.type === "ImportExpression" ||
        (node.type === "CallExpression" && node.callee?.name === "require")
      ) {
        references.push(
          ...referencesIn(
            `const expression = ${source.slice(node.start, node.end)}`,
            `${filename}.ts`,
          ),
        );
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visitTemplate);
        else if (value && typeof value === "object") visitTemplate(value);
      }
    };
    visitTemplate(component.fragment);
    return references;
  }
  const file = ts.createSourceFile(
    filename,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const references = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      references.push({
        specifier: node.moduleSpecifier.text,
        typeOnly: Boolean(node.isTypeOnly || node.importClause?.isTypeOnly),
      });
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      references.push({ specifier: node.arguments[0].text, typeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return references;
}
export function importsIn(source, filename) {
  return referencesIn(source, filename).map(({ specifier }) => specifier);
}

function matchingPath(specifier, paths) {
  return ts.matchPatternOrExact(ts.tryParsePatterns({ ...paths }), specifier);
}

function resolveAliasTarget(substitution, capture, filename, options, host) {
  const expanded = capture
    ? ts.replaceFirstStar(substitution, capture)
    : substitution;
  const candidate = resolve(ts.getPathsBasePath(options, host), expanded);
  if (
    (candidate.endsWith(".svelte") ||
      ts.isAnySupportedFileExtension(substitution)) &&
    ts.sys.fileExists(candidate)
  )
    return realpathSync(candidate);
  const resolved = ts.resolveModuleName(
    candidate,
    filename,
    { ...options, paths: undefined },
    host,
  ).resolvedModule?.resolvedFileName;
  return resolved ? realpathSync(resolved) : undefined;
}

function resolveAlias(specifier, filename, options, host) {
  if (!options.paths || ts.isExternalModuleNameRelative(specifier)) return;
  const pattern = matchingPath(specifier, options.paths);
  if (!pattern) return;
  const key = typeof pattern === "string" ? pattern : ts.patternText(pattern);
  const capture =
    typeof pattern === "string"
      ? undefined
      : ts.matchedText(pattern, specifier);
  for (const substitution of options.paths[key]) {
    const target = resolveAliasTarget(
      substitution,
      capture,
      filename,
      options,
      host,
    );
    if (target) return target;
  }
}

function resolveReference(specifier, filename, appRoot, options) {
  if (specifier.startsWith("#entryway-ssr/")) {
    const owner = specifier.slice("#entryway-ssr/".length);
    const candidate = resolve(
      appRoot,
      owner === "ui" ? "src/ui/ssr.ts" : `src/features/${owner}/ssr.ts`,
    );
    return existsSync(candidate) ? realpathSync(candidate) : undefined;
  }
  if (
    ts.isExternalModuleNameRelative(specifier) &&
    specifier.endsWith(".svelte")
  ) {
    const candidate = resolve(dirname(filename), specifier);
    return ts.sys.fileExists(candidate) ? realpathSync(candidate) : undefined;
  }
  const host = { ...ts.sys, getCurrentDirectory: () => appRoot };
  const target = resolveAlias(specifier, filename, options, host);
  if (target) return target;
  const resolved = ts.resolveModuleName(
    specifier,
    filename,
    { ...options, paths: options.paths && { ...options.paths } },
    host,
  ).resolvedModule?.resolvedFileName;
  return resolved && ts.sys.fileExists(resolved)
    ? realpathSync(resolved)
    : resolved;
}

const departureComposition = "compose-accounts.mjs";
const departureVerifier = "plc/departure-verifier.ts";
const departureEntry = "database/drizzle/account-departure.ts";
const departureEvidence = "database/drizzle/account-departure-evidence.ts";
const departureExpectation =
  "database/drizzle/account-departure-expectation.ts";
const departureQueries = "database/drizzle/account-departure-queries.ts";
const departurePrivate = new Set([
  "database/drizzle/account-departure-cutoff.ts",
  departureEvidence,
  departureExpectation,
  departureQueries,
]);

// Operator scripts can import compiled modules. Resolve those to their real
// source as well, even when the operator build has not yet been run.
function departureImportViolation(
  specifier,
  filename,
  appRoot,
  options,
  resolved,
  typeOnly,
) {
  const root = canonicalPath(appRoot);
  const file = canonicalPath(filename);
  const sourceRoot = resolve(root, "src");
  const compiledRoot = resolve(root, "dist/src");
  const candidate =
    resolved ??
    (specifier.startsWith(".") ? resolve(dirname(file), specifier) : undefined);
  if (!candidate) return undefined;
  const compiled = normalize(relative(compiledRoot, candidate));
  const source = compiled.startsWith("../")
    ? resolved
    : resolveReference(
        `./${compiled}`,
        resolve(sourceRoot, "_architecture.ts"),
        root,
        options,
      );
  if (!source) return undefined;
  const target = normalize(relative(sourceRoot, source));
  const owner = normalize(relative(sourceRoot, file));
  if (
    (target === departureEntry &&
      owner !== departureComposition &&
      !(
        typeOnly &&
        [departureVerifier, departureEvidence, departureExpectation].includes(
          owner,
        )
      )) ||
    (departurePrivate.has(target) &&
      owner !== departureEntry &&
      !(owner === departureEvidence && target === departureExpectation) &&
      !(owner === departureExpectation && target === departureQueries))
  )
    return `${specifier}: account departure settlement may only be imported by ${departureComposition}`;
}

// Its name in the configuration, or the variable read from an environment. A
// message may name the variable.
const ucanSigningKey =
  /\badminUcanSigningKey\b|(?:[.{,]\s*|\[\s*["'`])ADMIN_UCAN_SIGNING_KEY\b/;
const ucanSigningKeyReaders = new Set(["config.mjs", "main.mjs"]);

export function moduleViolations(source, filename, appRoot, options) {
  const root = canonicalPath(appRoot);
  const file = canonicalPath(filename);
  const owner = normalize(relative(resolve(root, "src"), file));
  const violations = [];
  const allowedBoundary = /^(?:authentication|mail|database)\//.test(owner);
  if (
    !allowedBoundary &&
    /(?:^|\/)(?:[^/]*\.)?port\.[cm]?[jt]s$|(?:^|\/)(?:ports|adapters)\//.test(
      owner,
    )
  )
    violations.push("port/adapter module outside the three boundaries");
  if (
    !allowedBoundary &&
    /\binterface\s+\w*(?:Port|Transactor|Reader|Transport|Signer)\b/.test(
      source,
    )
  )
    violations.push(
      "interchangeable integration contract outside the three boundaries",
    );
  const pure =
    /(?:^|\/)(?:state-machine|validation|rules|custody)\.[cm]?[jt]s$/.test(
      owner,
    );
  for (const { specifier, typeOnly } of referencesIn(source, filename)) {
    if (
      /^(?:better-auth\/adapters\/drizzle|@better-auth\/drizzle-adapter)(?:\/|$)/.test(
        specifier,
      ) &&
      !owner.startsWith("database/")
    )
      violations.push(
        `${specifier}: authentication database adapter belongs to database`,
      );
    if (
      /^better-auth(?:\/|$)/.test(specifier) &&
      !owner.startsWith("authentication/") &&
      owner !== "database/drizzle/account-authority.mjs" &&
      owner !== "database/connection.ts"
    )
      violations.push(
        `${specifier}: Better Auth belongs to authentication or the pinned authority database helper`,
      );
    if (
      /^(?:better-sqlite3|node:sqlite|sqlite3|kysely|drizzle-orm|pg|pg-pool)(?:\/|$)/.test(
        specifier,
      ) &&
      !owner.startsWith("database/")
    )
      violations.push(`${specifier}: SQL belongs to database`);
    if (
      /^(?:nodemailer|smtp-server)(?:\/|$)/.test(specifier) &&
      !owner.startsWith("mail/")
    )
      violations.push(`${specifier}: SMTP belongs to mail`);
    if (
      pure &&
      /^(?:express|better-auth|better-sqlite3|sqlite3|kysely|drizzle-orm|pg|pg-pool|node:sqlite|node:https?|https?|@atproto\/xrpc-server)(?:\/|$)/.test(
        specifier,
      )
    )
      violations.push(`${specifier}: pure rules cannot depend on HTTP or SQL`);
    if (
      owner.endsWith(".svelte") &&
      !typeOnly &&
      /^(?:node:|(?:express|@atproto\/[^/]+|better-auth|@did-plc\/[^/]+|undici)(?:\/|$))/.test(
        specifier,
      )
    )
      violations.push(
        `${specifier}: Svelte components cannot use server modules`,
      );
    const resolved = resolveReference(specifier, file, root, options);
    const departureIssue = departureImportViolation(
      specifier,
      file,
      root,
      options,
      resolved,
      typeOnly,
    );
    if (departureIssue) violations.push(departureIssue);
    if (!resolved) {
      if (
        specifier.startsWith(".") ||
        specifier.startsWith("#entryway-ssr/") ||
        (!ts.isExternalModuleNameRelative(specifier) &&
          matchingPath(specifier, options.paths ?? {}))
      )
        violations.push(`${specifier}: unresolved local import`);
      continue;
    }
    // Classify the resolved provider as well: paths aliases and dynamic imports
    // must not bypass package ownership by hiding the original package name.
    const resolvedPackages = [
      ...normalize(resolved).matchAll(/node_modules\/((?:@[^/]+\/)?[^/]+)/g),
    ];
    const packageName = resolvedPackages.at(-1)?.[1];
    if (
      (packageName === "@better-auth/drizzle-adapter" ||
        (packageName === "better-auth" &&
          /\/adapters\/drizzle(?:-adapter)?\//.test(normalize(resolved)))) &&
      !owner.startsWith("database/")
    )
      violations.push(
        `${specifier}: resolved authentication database adapter belongs to database`,
      );
    if (
      packageName === "better-auth" &&
      !owner.startsWith("authentication/") &&
      owner !== "database/drizzle/account-authority.mjs" &&
      owner !== "database/connection.ts"
    )
      violations.push(
        `${specifier}: resolved Better Auth belongs to authentication`,
      );
    if (
      [
        "better-sqlite3",
        "sqlite3",
        "kysely",
        "drizzle-orm",
        "pg",
        "pg-pool",
      ].includes(packageName) &&
      !owner.startsWith("database/")
    )
      violations.push(`${specifier}: resolved SQL belongs to database`);
    if (
      ["nodemailer", "smtp-server"].includes(packageName) &&
      !owner.startsWith("mail/")
    )
      violations.push(`${specifier}: resolved SMTP belongs to mail`);
    if (
      pure &&
      [
        "better-auth",
        "better-sqlite3",
        "sqlite3",
        "kysely",
        "drizzle-orm",
        "pg",
        "pg-pool",
        "express",
        "@atproto/xrpc-server",
      ].includes(packageName)
    )
      violations.push(
        `${specifier}: pure rules cannot depend on resolved HTTP, authentication or SQL`,
      );
    const target = normalize(relative(resolve(root, "src"), resolve(resolved)));
    const ownFeature = /^features\/([^/]+)\//.exec(owner)?.[1];
    const targetFeature = /^features\/([^/]+)\//.exec(target)?.[1];
    if (ownFeature && targetFeature && ownFeature !== targetFeature)
      violations.push(
        `${specifier}: feature ${ownFeature} imports ${targetFeature} internals`,
      );
    if (pure && /^(?:database|http|pds|authentication)\//.test(target))
      violations.push(`${specifier}: pure rules depend on ${target}`);
    // Components render display data only. Binding checks, proofs, protocol
    // calls and credential writes stay with their feature owners.
    if (owner.endsWith(".svelte") && !typeOnly) {
      if (
        packageName &&
        !["svelte", "@hypercerts-org/ui-svelte", "@lucide/svelte"].includes(
          packageName,
        )
      )
        violations.push(
          `${specifier}: Svelte components cannot depend on ${packageName}`,
        );
      if (
        !packageName &&
        /^(?:database|http|pds|plc|authentication|mail|oauth|accounts)\//.test(
          target,
        )
      )
        violations.push(
          `${specifier}: Svelte components are display-only and cannot import ${target}`,
        );
    }
    if (target.startsWith("../tests/")) {
      const syntheticConcreteType =
        owner === "features/external-migration/import-account.ts" &&
        typeOnly &&
        /^\.\.\/tests\/fixtures\/(?:source-client|source-handoff)\.ts$/.test(
          target,
        );
      const syntheticComposition =
        owner === "app.mjs" &&
        target === "../tests/fixtures/synthetic-client.mjs";
      if (!syntheticConcreteType && !syntheticComposition)
        violations.push(
          `${specifier}: test helper outside explicitly synthetic composition`,
        );
    }
  }
  if (ucanSigningKey.test(source) && !ucanSigningKeyReaders.has(owner))
    violations.push(
      "the UCAN signing key may only be read where the process starts",
    );
  if (
    /\.sqlite\s*\.\s*(?:prepare|exec|transaction)\s*\(/.test(source) &&
    !owner.startsWith("database/")
  )
    violations.push("raw application SQL/transactions must stay in database");
  return violations;
}

export function checkArchitecture(appRoot) {
  const root = canonicalPath(appRoot);
  const configPath = ts.findConfigFile(
    root,
    ts.sys.fileExists,
    "tsconfig.json",
  );
  if (!configPath) throw Error("Missing TypeScript configuration");
  const loaded = ts.readConfigFile(configPath, ts.sys.readFile);
  if (loaded.error) throw Error("Invalid TypeScript configuration");
  const parsed = ts.parseJsonConfigFileContent(loaded.config, ts.sys, root);
  if (parsed.errors.length) throw Error("Invalid TypeScript configuration");
  const files = [];
  const walk = (dir, output, pattern = /\.(?:ts|mjs|svelte)$/) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = resolve(dir, entry.name);
      if (entry.isDirectory() && entry.name !== "node_modules")
        walk(path, output, pattern);
      else if (pattern.test(entry.name) && !entry.name.endsWith(".test.mjs"))
        output.push(path);
    }
  };
  walk(resolve(root, "src"), files);
  const violations = [];
  const scriptsRoot = resolve(root, "scripts");
  const scripts = [];
  if (existsSync(scriptsRoot)) walk(scriptsRoot, scripts, /\.(?:[cm]?[jt]s)$/);
  for (const file of scripts)
    for (const { specifier, typeOnly } of referencesIn(
      readFileSync(file, "utf8"),
      file,
    )) {
      const resolved = resolveReference(specifier, file, root, parsed.options);
      const problem = departureImportViolation(
        specifier,
        file,
        root,
        parsed.options,
        resolved,
        typeOnly,
      );
      if (problem)
        violations.push(`${normalize(relative(root, file))}: ${problem}`);
    }
  const graph = new Map();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    violations.push(
      ...moduleViolations(source, file, root, parsed.options).map(
        (issue) => `${normalize(relative(root, file))}: ${issue}`,
      ),
    );
    graph.set(
      file,
      referencesIn(source, file)
        .filter((ref) => !ref.typeOnly)
        .map(({ specifier }) =>
          resolveReference(specifier, file, root, parsed.options),
        )
        .filter((target) => target && files.includes(resolve(target)))
        .map((target) => resolve(target)),
    );
  }
  const done = new Set(),
    visiting = new Set();
  const visit = (file, chain) => {
    if (visiting.has(file)) {
      violations.push(
        `import cycle: ${[...chain, file].map((p) => normalize(relative(root, p))).join(" -> ")}`,
      );
      return;
    }
    if (done.has(file)) return;
    visiting.add(file);
    for (const target of graph.get(file) ?? []) visit(target, [...chain, file]);
    visiting.delete(file);
    done.add(file);
  };
  for (const file of files) visit(file, []);
  return { files: files.length, violations };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const result = checkArchitecture(resolve("."));
  for (const violation of result.violations) console.error(violation);
  console.log(
    `Checked ${result.files} application source files; ${result.violations.length} boundary violations`,
  );
  process.exitCode = result.violations.length ? 1 : 0;
}
