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

    // PostgreSQL escape string literal E'...' / e'...'
    if (
      (ch === "E" || ch === "e") &&
      next === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))
    ) {
      appendChar(ch);
      buf += next;
      i += 2;
      while (i < len) {
        const c = sql[i];
        buf += c;
        if (c === "\n") line++;
        if (c === "\\") {
          if (i + 1 < len) {
            buf += sql[i + 1];
            if (sql[i + 1] === "\n") line++;
            i += 2;
          } else {
            i++;
          }
          continue;
        }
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
 * (e.g., SECURITY DEFINER) can be inspected without body false positives.
 */
function stripQuotedBodies(stmt) {
  let out = "";
  let i = 0;
  while (i < stmt.length) {
    const ch = stmt[i];
    if (
      (ch === "E" || ch === "e") &&
      stmt[i + 1] === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(stmt[i - 1]))
    ) {
      out += "''";
      i += 2;
      while (i < stmt.length) {
        if (stmt[i] === "\\") {
          i += 2;
        } else if (stmt[i] === "'" && stmt[i + 1] === "'") {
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

/**
 * Strips dollar-quoted and AS '...' routine bodies while preserving SET search_path = '...' values.
 */
function stripRoutineBodiesOnly(stmt) {
  let out = "";
  let i = 0;
  while (i < stmt.length) {
    const ch = stmt[i];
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
    if (
      (ch === "A" || ch === "a") &&
      (stmt[i + 1] === "S" || stmt[i + 1] === "s") &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(stmt[i - 1])) &&
      i + 2 < stmt.length &&
      /\s/.test(stmt[i + 2])
    ) {
      let j = i + 2;
      while (j < stmt.length && /\s/.test(stmt[j])) j++;
      const isEsc = (stmt[j] === "E" || stmt[j] === "e") && stmt[j + 1] === "'";
      if (isEsc || stmt[j] === "'") {
        out += stmt.slice(i, j) + "''";
        i = isEsc ? j + 2 : j + 1;
        while (i < stmt.length) {
          if (isEsc && stmt[i] === "\\") {
            i += 2;
          } else if (stmt[i] === "'" && stmt[i + 1] === "'") {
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

function buildMatchingCloseMap(str) {
  const matchClose = new Int32Array(str.length).fill(-1);
  const stack = [];
  let inSingle = false;
  for (let i = 0; i < str.length; i++) {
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
    if (ch === "(") {
      stack.push(i);
    } else if (ch === ")") {
      if (stack.length > 0) {
        const openIdx = stack.pop();
        matchClose[openIdx] = i;
      }
    }
  }
  return matchClose;
}

function stripOuterParensLinear(str) {
  let left = 0;
  let right = str.length - 1;
  const matchClose = buildMatchingCloseMap(str);
  while (left <= right) {
    while (left <= right && /\s/.test(str[left])) left++;
    while (right >= left && /\s/.test(str[right])) right--;
    if (left < right && str[left] === "(" && matchClose[left] === right) {
      left++;
      right--;
    } else {
      break;
    }
  }
  return str.slice(left, right + 1);
}

function splitTopLevelOr(str) {
  const parts = [];
  let depth = 0;
  let inSingle = false;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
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
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")" && depth > 0) {
      depth--;
      continue;
    }
    if (
      depth === 0 &&
      (ch === "O" || ch === "o") &&
      (str[i + 1] === "R" || str[i + 1] === "r")
    ) {
      const prevOk = i === 0 || !/[A-Za-z0-9_$]/.test(str[i - 1]);
      const nextOk = i + 2 >= str.length || !/[A-Za-z0-9_$]/.test(str[i + 2]);
      if (prevOk && nextOk) {
        parts.push(str.slice(start, i));
        start = i + 2;
        i++;
      }
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function isTrivialTrueExpression(expr, depth = 0) {
  if (!expr || depth > 32) return false;
  const s = stripOuterParensLinear(expr.trim());
  if (!s) return false;

  if (
    /^(?:true|1\s*=\s*1|0\s*=\s*0|'t'\s*::\s*bool(?:ean)?|'true'\s*::\s*bool(?:ean)?)$/i.test(s)
  ) {
    return true;
  }

  const notMatch = /^NOT\b([\s\S]+)$/i.exec(s);
  if (notMatch) {
    const inner = stripOuterParensLinear(notMatch[1].trim());
    if (
      /^(?:false|0\s*=\s*1|1\s*=\s*0|'f'\s*::\s*bool(?:ean)?|'false'\s*::\s*bool(?:ean)?)$/i.test(
        inner
      )
    ) {
      return true;
    }
  }

  const disjuncts = splitTopLevelOr(s);
  if (disjuncts.length > 1) {
    return disjuncts.some((part) => isTrivialTrueExpression(part, depth + 1));
  }

  return false;
}

const MULTI_WORD_SQL_TYPES = [
  "character varying",
  "timestamp with time zone",
  "timestamp without time zone",
  "time with time zone",
  "time without time zone",
  "double precision",
  "bit varying"
];

const SQL_TYPE_ALIASES = new Map([
  ["int", "integer"],
  ["int4", "integer"],
  ["int8", "bigint"],
  ["int2", "smallint"],
  ["bool", "boolean"],
  ["varchar", "character varying"],
  ["float8", "double precision"],
  ["float4", "real"],
  ["timestamptz", "timestamp with time zone"],
  ["timetz", "time with time zone"]
]);

function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let inSingle = false;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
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
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function stripDefaultValue(paramStr) {
  let depth = 0;
  let inSingle = false;
  for (let i = 0; i < paramStr.length; i++) {
    const ch = paramStr[i];
    if (ch === "'") {
      if (inSingle && paramStr[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")" && depth > 0) {
      depth--;
      continue;
    }
    if (depth === 0) {
      if (ch === "=") {
        return paramStr.slice(0, i);
      }
      if (
        (i === 0 || /\s/.test(paramStr[i - 1])) &&
        /^DEFAULT(?:\s|$)/i.test(paramStr.slice(i))
      ) {
        return paramStr.slice(0, i);
      }
    }
  }
  return paramStr;
}

function normalizeArgSignature(rawArgs) {
  if (!rawArgs || !rawArgs.trim()) return "";
  const rawParams = splitTopLevelCommas(rawArgs);
  const normalizedTypes = [];

  for (const rawParam of rawParams) {
    let p = stripDefaultValue(rawParam)
      .replace(/"/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (!p) continue;

    if (/^out\s+/i.test(p)) continue;
    p = p.replace(/^(?:in|inout|variadic)\s+/i, "").trim();
    if (!p) continue;

    p = p.replace(/\s*\.\s*/g, ".").replace(/\s*\(\s*/g, "(").replace(/\s*,\s*/g, ",").replace(/\s*\)\s*/g, ")").replace(/\s*\[\s*\]/g, "[]");

    const startsWithMultiWord = MULTI_WORD_SQL_TYPES.some(
      (mw) => p === mw || p.startsWith(`${mw}(`) || p.startsWith(`${mw}[]`)
    );

    if (!startsWithMultiWord) {
      const spaceIdx = p.indexOf(" ");
      if (spaceIdx !== -1) {
        p = p.slice(spaceIdx + 1).trim();
      }
    }

    const suffixMatch = /^([^([]+)(\([^)]*\))?(\[\])?$/.exec(p);
    if (suffixMatch) {
      const base = suffixMatch[1].trim();
      const canonical = SQL_TYPE_ALIASES.get(base) || base;
      p = `${canonical}${suffixMatch[2] || ""}${suffixMatch[3] || ""}`;
    }

    normalizedTypes.push(p);
  }

  return normalizedTypes.join(",");
}

function parseSearchPathClause(stmtForSearchPath) {
  if (/\bRESET\s+search_path\b/i.test(stmtForSearchPath)) {
    return "reset";
  }
  const setMatch =
    /\bSET\s+search_path\s*(?:=|TO)\s*([^;]*?)(?=\s+(?:AS|LANGUAGE|SECURITY|VOLATILE|STABLE|IMMUTABLE|STRICT|CALLED|RETURNS|COST|ROWS|PARALLEL|SET|RESET|EXTERNAL)\b|$)/i.exec(
      stmtForSearchPath
    );
  if (!setMatch) return null;
  const val = setMatch[1].trim();
  if (!val || /pg_temp|\$user/i.test(val)) {
    return "unsafe";
  }
  return "safe";
}

const IDENT_PART = `(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QUALIFIED_IDENT = `(${IDENT_PART}(?:\\s*\\.\\s*${IDENT_PART})?)`;

const CREATE_TABLE_RE = new RegExp(
  `^CREATE\\s+(?:(TEMP|TEMPORARY)\\s+)?(?:UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_IDENT}`,
  "i"
);
const DROP_TABLE_RE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+)$/i;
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
const CREATE_ROUTINE_RE = new RegExp(
  `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(FUNCTION|PROCEDURE)\\s+${QUALIFIED_IDENT}\\s*\\(`,
  "i"
);
const ALTER_ROUTINE_RE = new RegExp(
  `^ALTER\\s+(FUNCTION|PROCEDURE)\\s+${QUALIFIED_IDENT}(?:\\s*\\(|\\s+)`,
  "i"
);
const DROP_ROUTINE_RE = new RegExp(
  `^DROP\\s+(FUNCTION|PROCEDURE)\\s+(?:IF\\s+EXISTS\\s+)?${QUALIFIED_IDENT}`,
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
        const rawList = dropTable[1].trim().replace(/\s+(?:CASCADE|RESTRICT)\s*$/i, "");
        const names = rawList.split(",");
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
          const rawNew = renameMatch[1];
          const existing = tables.get(key);
          let renamed;
          if (!unquoteIdent(rawNew).includes(".")) {
            const origSchemaKey = key.slice(0, key.indexOf("."));
            const origDisplay = existing ? existing.display : display;
            const origDisplaySchema = origDisplay.includes(".")
              ? origDisplay.slice(0, origDisplay.indexOf("."))
              : null;
            const newTableName = unquoteIdent(rawNew).replace(/\s+/g, "");
            renamed = {
              key: `${origSchemaKey}.${newTableName.toLowerCase()}`,
              display: origDisplaySchema ? `${origDisplaySchema}.${newTableName}` : newTableName
            };
          } else {
            renamed = normalizeQualifiedName(rawNew);
          }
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

      // 7. CREATE [OR REPLACE] FUNCTION / PROCEDURE
      const createRoutine = CREATE_ROUTINE_RE.exec(sql);
      if (createRoutine) {
        const kind = createRoutine[1].toLowerCase();
        const { key, display } = normalizeQualifiedName(createRoutine[2]);
        const argsRaw = extractParenExpr(sql, createRoutine.index + createRoutine[0].length - 1);
        const sig = normalizeArgSignature(argsRaw || "");
        const rKey = `${kind}::${key}(${sig})`;
        const headerOnly = stripQuotedBodies(sql);
        const searchPathHeader = stripRoutineBodiesOnly(sql);
        const securityDefiner = /\bSECURITY\s+DEFINER\b/i.test(headerOnly);
        const searchPathState = parseSearchPathClause(searchPathHeader);
        const hasSearchPath = searchPathState === "safe";
        functions.set(rKey, {
          key: rKey,
          kind,
          display,
          file: file.path,
          line,
          securityDefiner,
          hasSearchPath
        });
        continue;
      }

      // 8. ALTER FUNCTION / PROCEDURE
      const alterRoutine = ALTER_ROUTINE_RE.exec(sql);
      if (alterRoutine) {
        const kind = alterRoutine[1].toLowerCase();
        const { key } = normalizeQualifiedName(alterRoutine[2]);
        const hasParens = alterRoutine[0].trimEnd().endsWith("(");
        const targets = [];
        if (hasParens) {
          const argsRaw = extractParenExpr(sql, alterRoutine.index + alterRoutine[0].length - 1);
          const sig = normalizeArgSignature(argsRaw || "");
          const existing = functions.get(`${kind}::${key}(${sig})`);
          if (existing) targets.push(existing);
        } else {
          const prefix = `${kind}::${key}(`;
          for (const [k, v] of functions.entries()) {
            if (k.startsWith(prefix)) targets.push(v);
          }
        }
        if (targets.length > 0) {
          const headerOnly = stripQuotedBodies(sql);
          const searchPathHeader = stripRoutineBodiesOnly(sql);
          const searchPathState = parseSearchPathClause(searchPathHeader);
          for (const existing of targets) {
            if (searchPathState === "safe") {
              existing.hasSearchPath = true;
            } else if (searchPathState === "unsafe" || searchPathState === "reset") {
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
        }
        continue;
      }

      // 9. DROP FUNCTION / PROCEDURE
      const dropRoutine = DROP_ROUTINE_RE.exec(sql);
      if (dropRoutine) {
        const kind = dropRoutine[1].toLowerCase();
        const { key } = normalizeQualifiedName(dropRoutine[2]);
        const afterName = sql.slice(dropRoutine.index + dropRoutine[0].length).trimStart();
        if (afterName.startsWith("(")) {
          const argsRaw = extractParenExpr(sql, dropRoutine.index + dropRoutine[0].length);
          const sig = normalizeArgSignature(argsRaw || "");
          functions.delete(`${kind}::${key}(${sig})`);
        } else {
          const prefix = `${kind}::${key}(`;
          for (const k of [...functions.keys()]) {
            if (k.startsWith(prefix)) {
              functions.delete(k);
            }
          }
        }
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
      const kindLabel = fn.kind === "procedure" ? "procedure" : "function";
      const kindUpper = fn.kind === "procedure" ? "PROCEDURE" : "FUNCTION";
      const kindCap = fn.kind === "procedure" ? "Procedure" : "Function";
      findings.push({
        ruleId: "sql/security-definer-search-path",
        category: "sql-rls",
        severity: "high",
        file: fn.file,
        line: fn.line,
        title: `SECURITY DEFINER ${kindLabel} "${fn.display}" lacks SET search_path`,
        message: `${kindCap} "${fn.display}" runs with SECURITY DEFINER without a fixed search_path, risking search_path hijacking.`,
        fix: `Add SET search_path = '' (or SET search_path = public) to the CREATE OR REPLACE ${kindUpper} "${fn.display}" definition.`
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
