import path from "node:path";

/**
 * Strips SQL comments (-- and nested /* ... * /) while splitting statements on top-level
 * semicolons and respecting single-quoted strings, double-quoted identifiers, and dollar-quoted blocks.
 * Preserves accurate 1-based line numbers for each statement.
 * @param {string} sql
 * @returns {Array<{ sql: string, line: number }>}
 */
export function splitSqlStatements(sql) {
  const statements = [];
  const len = sql.length;
  let i = 0;
  let line = 1;
  let buf = "";
  let stmtStartLine = null;

  function appendChar(ch) {
    if (stmtStartLine === null && !/\s/.test(ch)) {
      stmtStartLine = line;
    }
    buf += ch;
  }

  function flush() {
    const trimmed = buf.trim();
    if (trimmed) {
      statements.push({ sql: trimmed, line: stmtStartLine ?? line });
    }
    buf = "";
    stmtStartLine = null;
  }

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comment: -- ...
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") {
        i++;
      }
      if (buf.length > 0 && !/\s$/.test(buf)) buf += " ";
      continue;
    }

    // Block comment: /* ... */ (supports PostgreSQL nested block comments)
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          if (sql[i] === "\n") line++;
          i++;
        }
      }
      if (buf.length > 0 && !/\s$/.test(buf)) buf += " ";
      continue;
    }

    // Single-quoted string '...'
    if (ch === "'") {
      appendChar(ch);
      i++;
      while (i < len) {
        const c = sql[i];
        buf += c;
        if (c === "\n") line++;
        if (c === "'") {
          if (sql[i + 1] === "'") {
            buf += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Double-quoted identifier "..."
    if (ch === '"') {
      appendChar(ch);
      i++;
      while (i < len) {
        const c = sql[i];
        buf += c;
        if (c === "\n") line++;
        if (c === '"') {
          if (sql[i + 1] === '"') {
            buf += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Dollar-quoted block: $tag$...$tag$ or $$...$$
    if (ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        if (stmtStartLine === null) stmtStartLine = line;
        buf += tag;
        i += tag.length;
        const endIdx = sql.indexOf(tag, i);
        if (endIdx === -1) {
          const rest = sql.slice(i);
          for (const rc of rest) {
            if (rc === "\n") line++;
          }
          buf += rest;
          i = len;
        } else {
          const inner = sql.slice(i, endIdx);
          for (const ic of inner) {
            if (ic === "\n") line++;
          }
          buf += inner + tag;
          i = endIdx + tag.length;
        }
        continue;
      }
    }

    // Statement terminator
    if (ch === ";") {
      flush();
      i++;
      continue;
    }

    if (ch === "\n") line++;
    appendChar(ch);
    i++;
  }

  flush();
  return statements;
}

/**
 * Replaces single-quoted and dollar-quoted bodies with empty markers so outer SQL clauses
 * (e.g., SECURITY DEFINER, SET search_path) can be inspected without body false positives.
 */
function stripQuotedBodies(stmt) {
  let out = "";
  let i = 0;
  while (i < stmt.length) {
    const ch = stmt[i];
    if (ch === "'") {
      out += "''";
      i++;
      while (i < stmt.length) {
        if (stmt[i] === "'" && stmt[i + 1] === "'") {
          i += 2;
        } else if (stmt[i] === "'") {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(stmt.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        out += "''";
        const endIdx = stmt.indexOf(tag, i + tag.length);
        i = endIdx === -1 ? stmt.length : endIdx + tag.length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function unquoteIdent(ident) {
  return ident.replace(/"/g, "").trim();
}

function normalizeQualifiedName(raw) {
  const cleaned = unquoteIdent(raw).replace(/\s+/g, "");
  const parts = cleaned.split(".");
  if (parts.length === 1) {
    return {
      key: `public.${parts[0].toLowerCase()}`,
      display: parts[0]
    };
  }
  const schema = parts[parts.length - 2];
  const name = parts[parts.length - 1];
  return {
    key: `${schema.toLowerCase()}.${name.toLowerCase()}`,
    display: `${schema}.${name}`
  };
}

function extractParenExpr(str, startAfterKeywordIdx) {
  const openIdx = str.indexOf("(", startAfterKeywordIdx);
  if (openIdx === -1) return null;
  let depth = 0;
  let inSingle = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'") {
      if (inSingle && str[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return str.slice(openIdx + 1, i);
      }
    }
  }
  return null;
}

function isTrivialTrueExpression(expr) {
  if (!expr) return false;
  let s = expr.trim();
  // Strip redundant outer parentheses: ((true)) -> true
  while (s.startsWith("(") && s.endsWith(")")) {
    const inner = s.slice(1, -1).trim();
    let depth = 0;
    let balanced = true;
    for (const c of inner) {
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth < 0) {
          balanced = false;
          break;
        }
      }
    }
    if (balanced && depth === 0) {
      s = inner;
    } else {
      break;
    }
  }
  return /^(?:true|1\s*=\s*1)$/i.test(s);
}

const IDENT_PART = `(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QUALIFIED_IDENT = `(${IDENT_PART}(?:\\s*\\.\\s*${IDENT_PART})?)`;

const CREATE_TABLE_RE = new RegExp(
  `^CREATE\\s+(?:(TEMP|TEMPORARY)\\s+)?(?:UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_IDENT}`,
  "i"
);
const DROP_TABLE_RE = new RegExp(
  `^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(.+?)(?:\\s+(?:CASCADE|RESTRICT))?$`,
  "i"
);
const ALTER_TABLE_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${QUALIFIED_IDENT}\\s+([\\s\\S]+)$`,
  "i"
);
const CREATE_POLICY_RE = new RegExp(
  `^CREATE\\s+POLICY\\s+(${IDENT_PART})\\s+ON\\s+${QUALIFIED_IDENT}\\s*([\\s\\S]*)$`,
  "i"
);
const ALTER_POLICY_RE = new RegExp(
  `^ALTER\\s+POLICY\\s+(${IDENT_PART})\\s+ON\\s+${QUALIFIED_IDENT}\\s+([\\s\\S]+)$`,
  "i"
);
const DROP_POLICY_RE = new RegExp(
  `^DROP\\s+POLICY\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_PART})\\s+ON\\s+${QUALIFIED_IDENT}`,
  "i"
);
const CREATE_FUNCTION_RE = new RegExp(
  `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+${QUALIFIED_IDENT}\\s*\\(`,
  "i"
);
const ALTER_FUNCTION_RE = new RegExp(
  `^ALTER\\s+FUNCTION\\s+${QUALIFIED_IDENT}\\s*\\(`,
  "i"
);
const DROP_FUNCTION_RE = new RegExp(
  `^DROP\\s+FUNCTION\\s+(?:IF\\s+EXISTS\\s+)?${QUALIFIED_IDENT}`,
  "i"
);

function parsePolicyClauses(rest) {
  let operation = "ALL";
  const forMatch = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(rest);
  if (forMatch) {
    operation = forMatch[1].toUpperCase();
  }

  let isServiceRoleOnly = false;
  const toMatch = /\bTO\s+([\s\S]+?)(?=\bUSING\b|\bWITH\s+CHECK\b|$)/i.exec(rest);
  if (toMatch) {
    const roles = toMatch[1]
      .split(",")
      .map((r) => unquoteIdent(r).toLowerCase())
      .filter(Boolean);
    if (roles.length > 0 && roles.every((r) => r === "service_role")) {
      isServiceRoleOnly = true;
    }
  }

  let usingExpr = null;
  const usingMatch = /\bUSING\s*\(/i.exec(rest);
  if (usingMatch) {
    usingExpr = extractParenExpr(rest, usingMatch.index);
  }

  let withCheckExpr = null;
  const checkMatch = /\bWITH\s+CHECK\s*\(/i.exec(rest);
  if (checkMatch) {
    withCheckExpr = extractParenExpr(rest, checkMatch.index);
  }

  return {
    operation,
    isServiceRoleOnly,
    usingTrue: isTrivialTrueExpression(usingExpr),
    withCheckTrue: isTrivialTrueExpression(withCheckExpr)
  };
}

/**
 * Analyzes SQL migration files chronologically and emits findings from the FINAL state.
 * @param {Array<{ path: string, content: string }>} sqlFiles
 * @returns {Array<object>}
 */
export function analyzeSqlMigrations(sqlFiles) {
  const sortedFiles = [...sqlFiles].sort((a, b) => {
    const baseCmp = path
      .basename(a.path)
      .localeCompare(path.basename(b.path), "en", { numeric: true, sensitivity: "base" });
    if (baseCmp !== 0) return baseCmp;
    return a.path.localeCompare(b.path, "en", { numeric: true, sensitivity: "base" });
  });

  const tables = new Map();
  const policies = new Map();
  const functions = new Map();

  for (const file of sortedFiles) {
    const statements = splitSqlStatements(file.content);

    for (const { sql, line } of statements) {
      // 1. CREATE TABLE
      const createTable = CREATE_TABLE_RE.exec(sql);
      if (createTable) {
        if (createTable[1]) continue; // TEMP / TEMPORARY table
        const { key, display } = normalizeQualifiedName(createTable[2]);
        if (!tables.has(key)) {
          tables.set(key, {
            key,
            display,
            file: file.path,
            line,
            rlsEnabled: false
          });
        }
        continue;
      }

      // 2. DROP TABLE
      const dropTable = DROP_TABLE_RE.exec(sql);
      if (dropTable) {
        const names = dropTable[1].split(",");
        for (const rawName of names) {
          const clean = rawName.trim().split(/\s+/)[0];
          if (!clean) continue;
          const { key } = normalizeQualifiedName(clean);
          tables.delete(key);
          for (const pKey of [...policies.keys()]) {
            if (pKey.startsWith(`${key}::`)) {
              policies.delete(pKey);
            }
          }
        }
        continue;
      }

      // 3. ALTER TABLE ... ENABLE/DISABLE ROW LEVEL SECURITY / RENAME TO
      const alterTable = ALTER_TABLE_RE.exec(sql);
      if (alterTable) {
        const { key, display } = normalizeQualifiedName(alterTable[1]);
        const rest = alterTable[2];

        const renameMatch = new RegExp(`^RENAME\\s+TO\\s+${QUALIFIED_IDENT}`, "i").exec(rest);
        if (renameMatch) {
          const renamed = normalizeQualifiedName(renameMatch[1]);
          const existing = tables.get(key);
          if (existing) {
            tables.delete(key);
            tables.set(renamed.key, { ...existing, key: renamed.key, display: renamed.display });
          }
          for (const [pKey, pVal] of [...policies.entries()]) {
            if (pKey.startsWith(`${key}::`)) {
              policies.delete(pKey);
              const suffix = pKey.slice(key.length + 2);
              policies.set(`${renamed.key}::${suffix}`, {
                ...pVal,
                tableKey: renamed.key,
                tableDisplay: renamed.display
              });
            }
          }
          continue;
        }

        if (/\bENABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(rest)) {
          const existing = tables.get(key);
          if (existing) {
            existing.rlsEnabled = true;
          } else {
            tables.set(key, {
              key,
              display,
              file: file.path,
              line,
              rlsEnabled: true
            });
          }
        } else if (/\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(rest)) {
          const existing = tables.get(key);
          if (existing) {
            existing.rlsEnabled = false;
            existing.file = file.path;
            existing.line = line;
          } else {
            tables.set(key, {
              key,
              display,
              file: file.path,
              line,
              rlsEnabled: false
            });
          }
        }
        continue;
      }

      // 4. CREATE POLICY
      const createPolicy = CREATE_POLICY_RE.exec(sql);
      if (createPolicy) {
        const policyName = unquoteIdent(createPolicy[1]);
        const { key: tableKey, display: tableDisplay } = normalizeQualifiedName(createPolicy[2]);
        const clauses = parsePolicyClauses(createPolicy[3]);
        const pKey = `${tableKey}::${policyName.toLowerCase()}`;
        policies.set(pKey, {
          policyName,
          tableKey,
          tableDisplay,
          file: file.path,
          line,
          ...clauses
        });
        continue;
      }

      // 5. ALTER POLICY
      const alterPolicy = ALTER_POLICY_RE.exec(sql);
      if (alterPolicy) {
        const policyName = unquoteIdent(alterPolicy[1]);
        const { key: tableKey } = normalizeQualifiedName(alterPolicy[2]);
        const pKey = `${tableKey}::${policyName.toLowerCase()}`;
        const existing = policies.get(pKey);
        if (existing) {
          const rest = alterPolicy[3];
          const updated = parsePolicyClauses(rest);
          if (/\bUSING\s*\(/i.test(rest)) existing.usingTrue = updated.usingTrue;
          if (/\bWITH\s+CHECK\s*\(/i.test(rest)) existing.withCheckTrue = updated.withCheckTrue;
          if (/\bTO\b/i.test(rest)) existing.isServiceRoleOnly = updated.isServiceRoleOnly;
          existing.file = file.path;
          existing.line = line;
        }
        continue;
      }

      // 6. DROP POLICY
      const dropPolicy = DROP_POLICY_RE.exec(sql);
      if (dropPolicy) {
        const policyName = unquoteIdent(dropPolicy[1]);
        const { key: tableKey } = normalizeQualifiedName(dropPolicy[2]);
        policies.delete(`${tableKey}::${policyName.toLowerCase()}`);
        continue;
      }

      // 7. CREATE [OR REPLACE] FUNCTION
      const createFn = CREATE_FUNCTION_RE.exec(sql);
      if (createFn) {
        const { key, display } = normalizeQualifiedName(createFn[1]);
        const headerOnly = stripQuotedBodies(sql);
        const securityDefiner = /\bSECURITY\s+DEFINER\b/i.test(headerOnly);
        const hasSearchPath = /\bSET\s+search_path\b/i.test(headerOnly);
        functions.set(key, {
          key,
          display,
          file: file.path,
          line,
          securityDefiner,
          hasSearchPath
        });
        continue;
      }

      // 8. ALTER FUNCTION
      const alterFn = ALTER_FUNCTION_RE.exec(sql);
      if (alterFn) {
        const { key } = normalizeQualifiedName(alterFn[1]);
        const existing = functions.get(key);
        if (existing) {
          const headerOnly = stripQuotedBodies(sql);
          if (/\bSET\s+search_path\b/i.test(headerOnly)) {
            existing.hasSearchPath = true;
          } else if (/\bRESET\s+search_path\b/i.test(headerOnly)) {
            existing.hasSearchPath = false;
            existing.file = file.path;
            existing.line = line;
          }
          if (/\bSECURITY\s+DEFINER\b/i.test(headerOnly)) {
            existing.securityDefiner = true;
          } else if (/\bSECURITY\s+INVOKER\b/i.test(headerOnly)) {
            existing.securityDefiner = false;
          }
        }
        continue;
      }

      // 9. DROP FUNCTION
      const dropFn = DROP_FUNCTION_RE.exec(sql);
      if (dropFn) {
        const { key } = normalizeQualifiedName(dropFn[1]);
        functions.delete(key);
      }
    }
  }

  const findings = [];

  for (const table of tables.values()) {
    if (!table.rlsEnabled) {
      findings.push({
        ruleId: "sql/missing-rls",
        category: "sql-rls",
        severity: "critical",
        file: table.file,
        line: table.line,
        title: `Table "${table.display}" does not have Row Level Security enabled`,
        message: `Table "${table.display}" was created without ENABLE ROW LEVEL SECURITY in the final migration state (exposed to PostgREST/anon access in Supabase).`,
        fix: `Add a migration with: ALTER TABLE ${table.display} ENABLE ROW LEVEL SECURITY; followed by explicit CREATE POLICY rules.`
      });
    }
  }

  for (const policy of policies.values()) {
    if (policy.isServiceRoleOnly) continue;
    const isPermissiveTrue = policy.usingTrue || policy.withCheckTrue;
    if (!isPermissiveTrue) continue;

    if (policy.operation === "SELECT") {
      findings.push({
        ruleId: "sql/permissive-select-policy",
        category: "sql-rls",
        severity: "info",
        file: policy.file,
        line: policy.line,
        title: `Public read policy "${policy.policyName}" on "${policy.tableDisplay}"`,
        message: `SELECT policy "${policy.policyName}" allows unrestricted reads with USING (true).`,
        fix: `Verify "${policy.tableDisplay}" is intentionally public catalog data; otherwise scope USING (...) to auth.uid() or authenticated roles.`
      });
    } else {
      findings.push({
        ruleId: "sql/permissive-write-policy",
        category: "sql-rls",
        severity: "high",
        file: policy.file,
        line: policy.line,
        title: `Permissive ${policy.operation} RLS policy "${policy.policyName}" on "${policy.tableDisplay}"`,
        message: `Write policy "${policy.policyName}" (${policy.operation}) on "${policy.tableDisplay}" uses USING (true) or WITH CHECK (true), allowing any user to mutate rows.`,
        fix: `Replace true with an ownership or role predicate, e.g. USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id).`
      });
    }
  }

  for (const fn of functions.values()) {
    if (fn.securityDefiner && !fn.hasSearchPath) {
      findings.push({
        ruleId: "sql/security-definer-search-path",
        category: "sql-rls",
        severity: "high",
        file: fn.file,
        line: fn.line,
        title: `SECURITY DEFINER function "${fn.display}" lacks SET search_path`,
        message: `Function "${fn.display}" runs with SECURITY DEFINER without a fixed search_path, risking search_path hijacking.`,
        fix: `Add SET search_path = '' (or SET search_path = public) to the CREATE OR REPLACE FUNCTION "${fn.display}" definition.`
      });
    }
  }

  return findings;
}

/**
 * Filters collected files for .sql files and runs chronological RLS analysis.
 * @param {Array<{ path: string, content: string }>} files
 * @returns {Array<object>}
 */
export function checkSqlRls(files) {
  const sqlFiles = files.filter((f) => f.path.toLowerCase().endsWith(".sql"));
  if (sqlFiles.length === 0) return [];
  return analyzeSqlMigrations(sqlFiles);
}
