const EXAMPLE_ENV_RE = /(?:^|\/)\.env(?:\.[^/]*)?\.(?:example|sample|template|dist)$/i;
const ENV_FILE_RE = /(?:^|\/)\.env(?:\.[^/]+)?$/i;

const PLACEHOLDER_RE =
  /^(?:your[_-]|changeme|change[_-]?me|replace[_-]?me|placeholder|example|dummy|sample|test[_-]?only|todo|tbd|insert[_-]|enter[_-]|add[_-]?your|put[_-]?your|fake[_-]|mock[_-]|redacted|none|null|undefined|x{3,}|y{3,}|z{3,}|\*{3,}|<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\})/i;

const ENV_REF_RE =
  /^(?:process\.env\.|import\.meta\.env\.|Deno\.env\.|os\.environ|ENV\[)/;

// Assemble signature prefixes dynamically so static push-protection scanners
// never mistake detector patterns for literal leaked credentials.
const STRIPE_LIVE_RE = new RegExp(
  "\\b(?:" + "sk" + "_live|" + "rk" + "_live)_[A-Za-z0-9]{16,}\\b",
  "g"
);
const STRIPE_TEST_RE = new RegExp(
  "\\b(?:" + "sk" + "_test|" + "rk" + "_test)_[A-Za-z0-9]{16,}\\b",
  "g"
);
const STRIPE_WHSEC_RE = new RegExp(
  "\\b" + "wh" + "sec_[A-Za-z0-9]{20,}\\b",
  "g"
);
const AWS_KEY_ID_RE = new RegExp(
  "\\b(?:" + "AK" + "IA|" + "AS" + "IA)[A-Z0-9]{16}\\b",
  "g"
);
const GITHUB_TOKEN_RE = new RegExp(
  "\\b(?:(?:" +
    ["gh" + "p", "gh" + "o", "gh" + "u", "gh" + "s", "gh" + "r"].join("|") +
    ")_[A-Za-z0-9]{30,}|" +
    "github" +
    "_pat_[A-Za-z0-9_]{30,})\\b",
  "g"
);
const PRIVATE_KEY_RE = new RegExp(
  "-----BEGIN " + "(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----"
);

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

const CLIENT_EXPOSED_NAME = "(?:NEXT_PUBLIC|VITE|EXPO_PUBLIC)_[A-Z0-9_]+";
const CLIENT_EXPOSED_IDENT_RE = new RegExp(`\\b(${CLIENT_EXPOSED_NAME})\\b`, "g");
const SENSITIVE_KEYWORD_RE = /(?:SECRET|SERVICE_ROLE|PRIVATE_KEY|WEBHOOK_SECRET|DATABASE_URL)/i;
const CLIENT_EXPOSED_ENV_RE = new RegExp(`^\\s*(?:export\\s+)?(${CLIENT_EXPOSED_NAME})\\s*=`, "i");
const CLIENT_EXPOSED_CODE_RE = new RegExp(
  `(?:(?:process\\.env|import\\.meta\\.env|Deno\\.env|env)\\s*(?:\\.\\s*|\\[\\s*['"\`])|Deno\\.env\\.get\\(\\s*['"\`])(${CLIENT_EXPOSED_NAME})\\b`,
  "g"
);
const CLIENT_EXPOSED_DESTRUCTURE_RE =
  /(?:const|let|var)\s*\{([^}]{1,500})\}\s*=\s*(?:process\.env|import\.meta\.env|Deno\.env|env)\b/g;

const SUPABASE_ROLE_ASSIGN_RE =
  /\bSUPABASE_SERVICE_ROLE_KEY\s*[:=]\s*['"]?([^\s'"`#,;]{16,})['"]?/i;
const STRIPE_SECRET_ASSIGN_RE =
  /\bSTRIPE_SECRET_KEY\s*[:=]\s*['"]?([^\s'"`#,;]{16,})['"]?/i;
const AWS_SECRET_ASSIGN_RE =
  /\bAWS_SECRET_ACCESS_KEY\s*[:=]\s*['"]?([A-Za-z0-9/+=]{30,})['"]?/i;
const POSTGRES_URL_RE =
  /postgres(?:ql)?:\/\/([^:\s'"`/]+):([^\s'"`]+)@([^/\s'"`:?@]+)/gi;

function maskSecret(value) {
  if (!value || value.length < 20) return "***REDACTED***";
  return `${value.slice(0, 4)}***`;
}

function isPlaceholder(value) {
  if (!value) return true;
  const trimmed = value.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed || trimmed.length < 4) return true;
  if (ENV_REF_RE.test(trimmed)) return true;
  if (PLACEHOLDER_RE.test(trimmed)) return true;
  if (/^(?:your|my|sample|demo|test|example|fake|dummy)[_-]?(?:key|secret|token|password|pwd)/i.test(trimmed)) {
    return true;
  }
  if (/^(.)\1{5,}$/.test(trimmed)) return true;
  return false;
}

function decodeJwtPayload(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const json =
      typeof Buffer !== "undefined"
        ? Buffer.from(padded, "base64").toString("utf8")
        : atob(padded);
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function isCommentLine(trimmed, isEnvFile) {
  if (!trimmed) return true;
  if (isEnvFile) return trimmed.startsWith("#");
  return trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*");
}

/**
 * Scans a single text file for hardcoded secrets and dangerous client-exposed env variables.
 * @param {string} relPath
 * @param {string} content
 * @returns {Array<object>}
 */
export function scanSecretsInFile(relPath, content) {
  const findings = [];
  const isExampleEnv = EXAMPLE_ENV_RE.test(relPath);
  const isEnvFile = ENV_FILE_RE.test(relPath) || isExampleEnv;
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) continue;
    const commentOnly = isCommentLine(trimmed, isEnvFile);

    let lineHasCriticalJwtOrStripe = false;

    // 1. Dangerous client-exposed env vars (NEXT_PUBLIC_, VITE_, EXPO_PUBLIC_) — non-comment lines only
    if (!commentOnly) {
      if (isEnvFile) {
        const envMatch = CLIENT_EXPOSED_ENV_RE.exec(line);
        if (envMatch && SENSITIVE_KEYWORD_RE.test(envMatch[1])) {
          const varName = envMatch[1];
          findings.push({
            ruleId: "secret/client-exposed-env",
            category: "secrets",
            severity: "critical",
            file: relPath,
            line: lineNum,
            title: `Client-exposed sensitive env variable: ${varName}`,
            message: `Environment variable "${varName}" uses a public browser prefix while naming a server-only secret.`,
            fix: `Rename "${varName}" to remove the public prefix (NEXT_PUBLIC_/VITE_/EXPO_PUBLIC_) and access it only in server-side routes or Edge Functions.`
          });
        }
      } else if (
        line.includes("NEXT_PUBLIC_") ||
        line.includes("VITE_") ||
        line.includes("EXPO_PUBLIC_")
      ) {
        let seenVars = null;
        const pushCodeEnvFinding = (varName) => {
          if (!SENSITIVE_KEYWORD_RE.test(varName)) return;
          if (!seenVars) {
            seenVars = new Set();
          } else if (seenVars.has(varName)) {
            return;
          }
          seenVars.add(varName);
          findings.push({
            ruleId: "secret/client-exposed-env",
            category: "secrets",
            severity: "critical",
            file: relPath,
            line: lineNum,
            title: `Client-exposed sensitive env reference: ${varName}`,
            message: `Code references "${varName}", which bundles server-grade credentials into client JavaScript.`,
            fix: `Move this logic to a server-only API route or Server Action and rename "${varName}" without the public prefix.`
          });
        };

        CLIENT_EXPOSED_CODE_RE.lastIndex = 0;
        let codeMatch;
        while ((codeMatch = CLIENT_EXPOSED_CODE_RE.exec(line)) !== null) {
          pushCodeEnvFinding(codeMatch[1]);
        }

        CLIENT_EXPOSED_DESTRUCTURE_RE.lastIndex = 0;
        let destMatch;
        while ((destMatch = CLIENT_EXPOSED_DESTRUCTURE_RE.exec(line)) !== null) {
          CLIENT_EXPOSED_IDENT_RE.lastIndex = 0;
          let identMatch;
          while ((identMatch = CLIENT_EXPOSED_IDENT_RE.exec(destMatch[1])) !== null) {
            pushCodeEnvFinding(identMatch[1]);
          }
        }
      }
    }

    // 2. Live Stripe secret/restricted keys
    STRIPE_LIVE_RE.lastIndex = 0;
    let m;
    while ((m = STRIPE_LIVE_RE.exec(line)) !== null) {
      if (isPlaceholder(m[0])) continue;
      lineHasCriticalJwtOrStripe = true;
      findings.push({
        ruleId: "secret/stripe-live-key",
        category: "secrets",
        severity: "critical",
        file: relPath,
        line: lineNum,
        title: "Hardcoded live Stripe secret key",
        message: `Detected live Stripe secret key (${maskSecret(m[0])}) in file.`,
        fix: "Revoke and rotate this key in the Stripe Dashboard immediately, remove it from source files, and inject via server environment variables."
      });
    }

    // 3. Stripe webhook secrets
    STRIPE_WHSEC_RE.lastIndex = 0;
    while ((m = STRIPE_WHSEC_RE.exec(line)) !== null) {
      if (isPlaceholder(m[0])) continue;
      findings.push({
        ruleId: "secret/stripe-webhook-secret",
        category: "secrets",
        severity: "high",
        file: relPath,
        line: lineNum,
        title: "Hardcoded Stripe webhook signing secret",
        message: `Detected Stripe webhook secret (${maskSecret(m[0])}).`,
        fix: "Move the webhook signing secret into server-side environment variables and rotate it in the Stripe Dashboard if committed."
      });
    }

    // 4. AWS Access Key IDs
    AWS_KEY_ID_RE.lastIndex = 0;
    while ((m = AWS_KEY_ID_RE.exec(line)) !== null) {
      if (/EXAMPLE$/i.test(m[0])) continue;
      findings.push({
        ruleId: "secret/aws-access-key",
        category: "secrets",
        severity: "critical",
        file: relPath,
        line: lineNum,
        title: "Hardcoded AWS Access Key ID",
        message: `Detected AWS Access Key ID (${maskSecret(m[0])}).`,
        fix: "Deactivate and rotate the IAM access key in AWS Console, then use IAM roles or server environment variables."
      });
    }

    // 5. GitHub Personal Access Tokens
    GITHUB_TOKEN_RE.lastIndex = 0;
    while ((m = GITHUB_TOKEN_RE.exec(line)) !== null) {
      findings.push({
        ruleId: "secret/github-token",
        category: "secrets",
        severity: "critical",
        file: relPath,
        line: lineNum,
        title: "Hardcoded GitHub token",
        message: `Detected GitHub token (${maskSecret(m[0])}).`,
        fix: "Revoke the token in GitHub Developer Settings and store credentials in a secret manager."
      });
    }

    // 6. PEM Private Key Headers
    if (PRIVATE_KEY_RE.test(line)) {
      findings.push({
        ruleId: "secret/private-key",
        category: "secrets",
        severity: "critical",
        file: relPath,
        line: lineNum,
        title: "Hardcoded private key header",
        message: "Detected PEM private key block header in repository file.",
        fix: "Remove the private key from the codebase, rotate the keypair, and mount keys at runtime from a secret store."
      });
    }

    // 7. Supabase service_role JWTs (decoded payload inspection for low false positives)
    JWT_RE.lastIndex = 0;
    while ((m = JWT_RE.exec(line)) !== null) {
      const payload = decodeJwtPayload(m[0]);
      if (payload && payload.role === "service_role") {
        lineHasCriticalJwtOrStripe = true;
        findings.push({
          ruleId: "secret/supabase-service-role-jwt",
          category: "secrets",
          severity: "critical",
          file: relPath,
          line: lineNum,
          title: "Hardcoded Supabase service_role JWT",
          message: `Detected a Supabase JWT with role "service_role" (${maskSecret(m[0])}), which bypasses all Row Level Security.`,
          fix: "Rotate the Supabase JWT/service_role key if exposed and load SUPABASE_SERVICE_ROLE_KEY strictly from server-side environment variables."
        });
      }
    }

    // 8. Named secret assignments and standalone remote Postgres URLs (non-comment lines only)
    if (commentOnly) continue;

    if (!lineHasCriticalJwtOrStripe) {
      const supaAssign = SUPABASE_ROLE_ASSIGN_RE.exec(line);
      if (supaAssign && !isPlaceholder(supaAssign[1])) {
        if (!isExampleEnv || supaAssign[1].startsWith("eyJ")) {
          findings.push({
            ruleId: "secret/supabase-service-role-key",
            category: "secrets",
            severity: "critical",
            file: relPath,
            line: lineNum,
            title: "Hardcoded SUPABASE_SERVICE_ROLE_KEY",
            message: `Detected non-placeholder SUPABASE_SERVICE_ROLE_KEY assignment (${maskSecret(supaAssign[1])}).`,
            fix: "Remove the hardcoded key, rotate it in Supabase Project Settings -> API, and keep it in server-only env config."
          });
        }
      }

      const stripeAssign = STRIPE_SECRET_ASSIGN_RE.exec(line);
      if (stripeAssign && !isPlaceholder(stripeAssign[1])) {
        const val = stripeAssign[1];
        STRIPE_TEST_RE.lastIndex = 0;
        const isTest = STRIPE_TEST_RE.test(val);
        if (!isExampleEnv || isTest) {
          findings.push({
            ruleId: "secret/stripe-secret-assignment",
            category: "secrets",
            severity: isTest ? "medium" : "critical",
            file: relPath,
            line: lineNum,
            title: isTest ? "Hardcoded Stripe test key assignment" : "Hardcoded STRIPE_SECRET_KEY",
            message: `Detected STRIPE_SECRET_KEY assignment (${maskSecret(val)}).`,
            fix: "Store STRIPE_SECRET_KEY in untracked server environment variables rather than committed files."
          });
        }
      }
    }

    const awsAssign = AWS_SECRET_ASSIGN_RE.exec(line);
    if (awsAssign && !isPlaceholder(awsAssign[1]) && !isExampleEnv) {
      findings.push({
        ruleId: "secret/aws-secret-key",
        category: "secrets",
        severity: "critical",
        file: relPath,
        line: lineNum,
        title: "Hardcoded AWS_SECRET_ACCESS_KEY",
        message: `Detected AWS_SECRET_ACCESS_KEY assignment (${maskSecret(awsAssign[1])}).`,
        fix: "Rotate the AWS secret access key and move credentials to IAM roles or environment injection."
      });
    }

    if (!isExampleEnv) {
      POSTGRES_URL_RE.lastIndex = 0;
      let dbMatch;
      while ((dbMatch = POSTGRES_URL_RE.exec(line)) !== null) {
        const password = dbMatch[2];
        const host = dbMatch[3].toLowerCase();
        const isLocalHost =
          host === "localhost" || host === "127.0.0.1" || host === "db" || host === "postgres";
        const isDummyPassword =
          isPlaceholder(password) ||
          /^(?:postgres|password|pass|admin|secret|root)$/i.test(password);
        if (!isLocalHost && !isDummyPassword) {
          findings.push({
            ruleId: "secret/database-url-credentials",
            category: "secrets",
            severity: "high",
            file: relPath,
            line: lineNum,
            title: "Hardcoded remote database URL with credentials",
            message: `Detected connection string with embedded credentials for host "${host}".`,
            fix: "Remove the hardcoded connection string, rotate the database password, and inject DATABASE_URL at deploy time."
          });
          break;
        }
      }
    }
  }

  return findings;
}

/**
 * Runs secret scanning across all collected text files.
 * @param {Array<{ path: string, content: string }>} files
 * @returns {Array<object>}
 */
export function checkSecrets(files) {
  const findings = [];
  for (const file of files) {
    findings.push(...scanSecretsInFile(file.path, file.content));
  }
  return findings;
}
