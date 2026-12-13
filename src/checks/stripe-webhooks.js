import fs from "node:fs";
import path from "node:path";

const JS_TS_RE = /\.[cm]?[jt]sx?$/i;
const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures)\/|(?:\.|\/)(?:test|spec)\.[cm]?[jt]sx?$/i;

const STRIPE_IMPORT_RE = /(?:from\s+['"]stripe['"]|require\(\s*['"]stripe['"]\s*\))/;
const LOCAL_IMPORT_RE =
  /(?:import\s+(?=\S)[^;'"]{1,300}\s+from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;

/**
 * Strips comments from JS/TS source while preserving string literals verbatim
 * so import paths remain intact and commented-out imports are ignored.
 */
function stripCommentsOnly(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    // Preserve string / template literals verbatim
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        if (code[i] === "\\") {
          out += code[i];
          if (i + 1 < len) out += code[i + 1];
          i += 2;
          continue;
        }
        out += code[i];
        if (code[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Strips comments and string literals from JS/TS source so diagnostic strings
 * or comments never trigger webhook code pattern matches.
 */
function stripCommentsAndStrings(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    // Quoted strings / template literals
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += " ";
      i++;
      while (i < len) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === "\n") out += "\n";
        if (code[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

function getLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function resolveHelperContent(importerRelPath, specifier, fileMap, targetDir) {
  const importerDir = path.posix.dirname(importerRelPath.replace(/\\/g, "/"));
  const baseCandidate = path.posix.normalize(path.posix.join(importerDir, specifier));
  const candidates = [
    baseCandidate,
    `${baseCandidate}.ts`,
    `${baseCandidate}.tsx`,
    `${baseCandidate}.js`,
    `${baseCandidate}.mjs`,
    `${baseCandidate}.cjs`,
    `${baseCandidate}/index.ts`,
    `${baseCandidate}/index.tsx`,
    `${baseCandidate}/index.js`,
    `${baseCandidate}/index.mjs`
  ];

  let realRoot = null;
  if (targetDir) {
    try {
      realRoot = fs.realpathSync(targetDir);
    } catch {
      realRoot = null;
    }
  }

  for (const candidate of candidates) {
    if (fileMap.has(candidate)) {
      return fileMap.get(candidate);
    }
    if (targetDir && realRoot) {
      const abs = path.resolve(targetDir, candidate);
      const rel = path.relative(path.resolve(targetDir), abs);
      if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        try {
          const lstat = fs.lstatSync(abs);
          if (!lstat.isSymbolicLink() && lstat.isFile() && lstat.size <= 1024 * 1024) {
            const realAbs = fs.realpathSync(abs);
            const realRel = path.relative(realRoot, realAbs);
            if (realRel !== "" && !realRel.startsWith("..") && !path.isAbsolute(realRel)) {
              return fs.readFileSync(realAbs, "utf8");
            }
          }
        } catch {
          // Ignore unreadable helper
        }
      }
    }
  }
  return null;
}

function hasConstructEvent(codeStripped) {
  return /\bconstructEvent(?:Async)?\s*\(/.test(codeStripped);
}

function isStripeWebhookFile(relPath, content, codeStripped) {
  if (!JS_TS_RE.test(relPath) || TEST_FILE_RE.test(relPath)) return false;

  const normPath = relPath.replace(/\\/g, "/").toLowerCase();
  const hasWebhookPath = normPath.includes("webhook");
  const importsStripe = STRIPE_IMPORT_RE.test(content);
  const mentionsStripe = /\bstripe\b/i.test(content);
  const looksLikeHandler =
    /\b(?:POST|handler|app\.post|router\.post|Deno\.serve|NextRequest|Request)\b/.test(codeStripped) ||
    /\b(?:req|request)\s*\.\s*(?:json|text|arrayBuffer|body|headers)\b/.test(codeStripped);

  if (hasWebhookPath && mentionsStripe && looksLikeHandler) return true;
  if (importsStripe && (hasWebhookPath || /\bwebhook\b/i.test(content)) && looksLikeHandler) {
    return true;
  }
  return false;
}

/**
 * Inspects Stripe webhook files for signature verification and raw-body ordering.
 * Always emits at most `medium` severity warnings to avoid false-failing custom middleware.
 * @param {Array<{ path: string, content: string }>} files
 * @param {string} [targetDir]
 * @returns {Array<object>}
 */
export function checkStripeWebhooks(files, targetDir) {
  const findings = [];
  let fileMap = null;

  for (const file of files) {
    if (!JS_TS_RE.test(file.path) || TEST_FILE_RE.test(file.path) || !/\bstripe\b/i.test(file.content)) {
      continue;
    }

    const codeStripped = stripCommentsAndStrings(file.content);
    if (!isStripeWebhookFile(file.path, file.content, codeStripped)) continue;

    if (!fileMap) {
      fileMap = new Map();
      for (const f of files) {
        fileMap.set(f.path.replace(/\\/g, "/"), f.content);
      }
    }

    let verifiedInFile = hasConstructEvent(codeStripped);
    let verifiedInHelper = false;

    if (!verifiedInFile) {
      const commentsStripped = stripCommentsOnly(file.content);
      LOCAL_IMPORT_RE.lastIndex = 0;
      let match;
      while ((match = LOCAL_IMPORT_RE.exec(commentsStripped)) !== null) {
        const helperContent = resolveHelperContent(file.path, match[1], fileMap, targetDir);
        if (helperContent && hasConstructEvent(stripCommentsAndStrings(helperContent))) {
          verifiedInHelper = true;
          break;
        }
      }
    }

    const jsonCallMatch = /\b(?:req|request)\s*\.\s*json\s*\(/.exec(codeStripped);
    const constructMatch = /\bconstructEvent(?:Async)?\s*\(/.exec(codeStripped);
    const usesRawReader = /\b(?:req|request)\s*\.\s*(?:text|arrayBuffer)\s*\(/.test(codeStripped);

    if (jsonCallMatch && !usesRawReader) {
      const jsonIdx = jsonCallMatch.index;
      const constructBeforeJson = constructMatch && constructMatch.index < jsonIdx;
      if (!constructBeforeJson) {
        findings.push({
          ruleId: "stripe/webhook-json-before-verify",
          category: "stripe-webhooks",
          severity: "medium",
          file: file.path,
          line: getLineNumber(codeStripped, jsonIdx),
          title: "Stripe webhook reads parsed JSON instead of raw request body",
          message:
            "Detected req.json()/request.json() in a Stripe webhook handler. Parsing JSON alters formatting and breaks Stripe signature verification unless raw text is verified first.",
          fix: "Read the raw body with await request.text() (or raw Buffer in Express) and pass it directly to stripe.webhooks.constructEvent(rawBody, signature, webhookSecret)."
        });
        continue;
      }
    }

    if (!verifiedInFile && !verifiedInHelper) {
      findings.push({
        ruleId: "stripe/webhook-missing-construct-event",
        category: "stripe-webhooks",
        severity: "medium",
        file: file.path,
        line: 1,
        title: "Stripe webhook missing visible constructEvent verification",
        message:
          "No stripe.webhooks.constructEvent() call was found in this webhook file or its directly imported local helpers.",
        fix: "Verify the Stripe-Signature header using stripe.webhooks.constructEvent(rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET) before processing events."
      });
    }
  }

  return findings;
}
