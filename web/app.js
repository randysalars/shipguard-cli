(function () {
  "use strict";

  // Live Stripe Payment Links (50% deposits for sprints + monthly Care Retainer):
  const BOOKING_URL = "https://buy.stripe.com/9B6eVediA5ud4GMgCn2Fa05";
  const BOOKING_URLS = {
    quick: BOOKING_URL,
    sprint: "https://buy.stripe.com/3cI14o92kaOxb5a99V2Fa06",
    retainer: "https://buy.stripe.com/dRmdRaguM5udflqdqb2Fa07"
  };

  document.querySelectorAll("[data-booking-link]").forEach(function (link) {
    const tier = link.getAttribute("data-booking-link");
    link.href = (tier && BOOKING_URLS[tier]) ? BOOKING_URLS[tier] : BOOKING_URL;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  });

  // --- Shared SQL RLS Analyzer (mirrors src/checks/sql-rls.js) ---
  function isIdentChar(ch) {
    return Boolean(ch && /[A-Za-z0-9_$]/.test(ch));
  }

  function splitSqlStatements(sql) {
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
        while (i < len && sql[i] !== "\n") i++;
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

      // PostgreSQL escape string: E'...' or e'...'
      if ((ch === "e" || ch === "E") && next === "'" && !isIdentChar(sql[i - 1])) {
        appendChar(ch);
        appendChar(next);
        i += 2;
        while (i < len) {
          const c = sql[i];
          if (c === "\\" && i + 1 < len) {
            const esc = sql[i + 1];
            buf += c + esc;
            if (esc === "\n") line++;
            i += 2;
            continue;
          }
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

      // Standard single-quoted string '...'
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
            for (const rc of rest) if (rc === "\n") line++;
            buf += rest;
            i = len;
          } else {
            const inner = sql.slice(i, endIdx);
            for (const ic of inner) if (ic === "\n") line++;
            buf += inner + tag;
            i = endIdx + tag.length;
          }
          continue;
        }
      }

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
   * Strips dollar-quoted blocks ($tag$...$tag$) and `AS '...'` / `AS E'...'` function bodies
   * while preserving header attributes such as `SET search_path = 'public, pg_temp'`.
   */
  function stripQuotedBodies(stmt) {
    let out = "";
    let i = 0;
    while (i < stmt.length) {
      const ch = stmt[i];

      // Strip AS '...' or AS E'...' function/procedure bodies
      if ((ch === "a" || ch === "A") && (stmt[i + 1] === "s" || stmt[i + 1] === "S") && !isIdentChar(stmt[i - 1]) && /\s/.test(stmt[i + 2] || "")) {
        let j = i + 2;
        while (j < stmt.length && /\s/.test(stmt[j])) j++;
        let isEscape = false;
        if ((stmt[j] === "e" || stmt[j] === "E") && stmt[j + 1] === "'") {
          isEscape = true;
          j++;
        }
        if (stmt[j] === "'") {
          out += stmt.slice(i, j) + "''";
          i = j + 1;
          while (i < stmt.length) {
            if (isEscape && stmt[i] === "\\" && i + 1 < stmt.length) {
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

  function hasSafeSearchPath(headerOnly) {
    const re = /\bSET\s+search_path\b([^;\n]*)/gi;
    let match;
    let found = false;
    let unsafe = false;
    while ((match = re.exec(headerOnly)) !== null) {
      found = true;
      const tail = match[1];
      if (/(?:^|[^A-Za-z0-9_])(?:\$user|pg_temp)(?=$|[^A-Za-z0-9_])/i.test(tail)) {
        unsafe = true;
      }
    }
    return found && !unsafe;
  }

  function unquoteIdent(ident) {
    return ident.replace(/"/g, "").trim();
  }

  function normalizeQualifiedName(raw, defaultSchema) {
    const cleaned = unquoteIdent(raw).replace(/\s+/g, "");
    const parts = cleaned.split(".");
    if (parts.length === 1) {
      const schema = (defaultSchema || "public").toLowerCase();
      const displayPrefix = defaultSchema ? defaultSchema + "." : "";
      return {
        key: schema + "." + parts[0].toLowerCase(),
        display: displayPrefix + parts[0],
        hasExplicitSchema: false
      };
    }
    const schema = parts[parts.length - 2];
    const name = parts[parts.length - 1];
    return {
      key: schema.toLowerCase() + "." + name.toLowerCase(),
      display: schema + "." + name,
      hasExplicitSchema: true
    };
  }

  function extractParenExpr(str, startAfterKeywordIdx) {
    const openIdx = str.indexOf("(", startAfterKeywordIdx);
    if (openIdx === -1) return null;
    let depth = 0;
    let inSingle = false;
    let isEscape = false;
    for (let i = openIdx; i < str.length; i++) {
      const ch = str[i];
      if (inSingle) {
        if (isEscape && ch === "\\" && i + 1 < str.length) {
          i++;
          continue;
        }
        if (ch === "'") {
          if (str[i + 1] === "'") {
            i++;
            continue;
          }
          inSingle = false;
          isEscape = false;
        }
        continue;
      }
      if ((ch === "e" || ch === "E") && str[i + 1] === "'" && !isIdentChar(str[i - 1])) {
        inSingle = true;
        isEscape = true;
        i++;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        isEscape = false;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) return str.slice(openIdx + 1, i);
      }
    }
    return null;
  }

  function buildParenPairMap(s) {
    const pair = new Int32Array(s.length);
    pair.fill(-1);
    const stack = [];
    let inSingle = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "'") {
        if (inSingle && s[i + 1] === "'") {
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
          pair[openIdx] = i;
        }
      }
    }
    return pair;
  }

  function stripOuterParens(s, pair, start, end) {
    let l = start;
    let r = end;
    while (l <= r && /\s/.test(s[l])) l++;
    while (r >= l && /\s/.test(s[r])) r--;
    while (l < r && s[l] === "(" && pair[l] === r) {
      l++;
      r--;
      while (l <= r && /\s/.test(s[l])) l++;
      while (r >= l && /\s/.test(s[r])) r--;
    }
    return s.slice(l, r + 1);
  }

  function splitTopLevelOr(s) {
    const branches = [];
    let depth = 0;
    let inSingle = false;
    let last = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "'") {
        if (inSingle && s[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = !inSingle;
        continue;
      }
      if (inSingle) continue;
      if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        if (depth > 0) depth--;
      } else if (
        depth === 0 &&
        (ch === "o" || ch === "O") &&
        (s[i + 1] === "r" || s[i + 1] === "R") &&
        !isIdentChar(s[i - 1]) &&
        !isIdentChar(s[i + 2])
      ) {
        branches.push(s.slice(last, i));
        i += 1;
        last = i + 1;
      }
    }
    branches.push(s.slice(last));
    return branches;
  }

  function isTrivialTrueSlice(s, pair, start, end, depth) {
    if (depth > 8) return false;
    const trimmed = stripOuterParens(s, pair, start, end);
    if (!trimmed) return false;

    if (/^(?:true|1\s*=\s*1|0\s*=\s*0|(?:'t'|'true'|true|1)\s*::\s*bool(?:ean)?)$/i.test(trimmed)) {
      return true;
    }

    const notMatch = /^NOT\s+([\s\S]+)$/i.exec(trimmed);
    if (notMatch) {
      const operand = notMatch[1].trim();
      const opPair = buildParenPairMap(operand);
      const inner = stripOuterParens(operand, opPair, 0, operand.length - 1);
      if (/^(?:false|0\s*=\s*1|1\s*=\s*0|(?:'f'|'false'|false|0)\s*::\s*bool(?:ean)?)$/i.test(inner)) {
        return true;
      }
    }

    const orBranches = splitTopLevelOr(trimmed);
    if (orBranches.length > 1) {
      for (const branch of orBranches) {
        const bTrim = branch.trim();
        if (!bTrim) continue;
        const bPair = buildParenPairMap(bTrim);
        if (isTrivialTrueSlice(bTrim, bPair, 0, bTrim.length - 1, depth + 1)) {
          return true;
        }
      }
    }

    return false;
  }

  function isTrivialTrueExpression(expr) {
    if (!expr) return false;
    const s = expr.trim();
    if (!s) return false;
    const pair = buildParenPairMap(s);
    return isTrivialTrueSlice(s, pair, 0, s.length - 1, 0);
  }

  const IDENT_PART = '(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)';
  const QUALIFIED_IDENT = "(" + IDENT_PART + "(?:\\s*\\.\\s*" + IDENT_PART + ")?)";
  const CREATE_TABLE_RE = new RegExp("^CREATE\\s+(?:(TEMP|TEMPORARY)\\s+)?(?:UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?" + QUALIFIED_IDENT, "i");
  const DROP_TABLE_RE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+)$/i;
  const ALTER_TABLE_RE = new RegExp("^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?" + QUALIFIED_IDENT + "\\s+([\\s\\S]+)$", "i");
  const RENAME_TO_RE = new RegExp("^RENAME\\s+TO\\s+" + QUALIFIED_IDENT, "i");
  const CREATE_POLICY_RE = new RegExp("^CREATE\\s+POLICY\\s+(" + IDENT_PART + ")\\s+ON\\s+" + QUALIFIED_IDENT + "\\s*([\\s\\S]*)$", "i");
  const ALTER_POLICY_RE = new RegExp("^ALTER\\s+POLICY\\s+(" + IDENT_PART + ")\\s+ON\\s+" + QUALIFIED_IDENT + "\\s+([\\s\\S]+)$", "i");
  const DROP_POLICY_RE = new RegExp("^DROP\\s+POLICY\\s+(?:IF\\s+EXISTS\\s+)?(" + IDENT_PART + ")\\s+ON\\s+" + QUALIFIED_IDENT, "i");
  const CREATE_FUNCTION_RE = new RegExp("^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(FUNCTION|PROCEDURE)\\s+" + QUALIFIED_IDENT + "\\s*\\(", "i");
  const ALTER_FUNCTION_RE = new RegExp("^ALTER\\s+(FUNCTION|PROCEDURE)\\s+" + QUALIFIED_IDENT + "(?:\\s*\\(|\\s+)", "i");
  const DROP_FUNCTION_RE = new RegExp("^DROP\\s+(?:FUNCTION|PROCEDURE)\\s+(?:IF\\s+EXISTS\\s+)?" + QUALIFIED_IDENT, "i");

  function parsePolicyClauses(rest) {
    let operation = "ALL";
    const forMatch = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(rest);
    if (forMatch) operation = forMatch[1].toUpperCase();

    let isServiceRoleOnly = false;
    const toMatch = /\bTO\s+([\s\S]+?)(?=\bUSING\b|\bWITH\s+CHECK\b|$)/i.exec(rest);
    if (toMatch) {
      const roles = toMatch[1].split(",").map((r) => unquoteIdent(r).toLowerCase()).filter(Boolean);
      if (roles.length > 0 && roles.every((r) => r === "service_role")) isServiceRoleOnly = true;
    }

    const usingMatch = /\bUSING\s*\(/i.exec(rest);
    const checkMatch = /\bWITH\s+CHECK\s*\(/i.exec(rest);
    return {
      operation,
      isServiceRoleOnly,
      usingTrue: isTrivialTrueExpression(usingMatch ? extractParenExpr(rest, usingMatch.index) : null),
      withCheckTrue: isTrivialTrueExpression(checkMatch ? extractParenExpr(rest, checkMatch.index) : null)
    };
  }

  function analyzeSql(sqlText) {
    if (!sqlText.trim()) return [];
    const statements = splitSqlStatements(sqlText);
    const tables = new Map();
    const policies = new Map();
    const functions = new Map();
    const file = "migrations.sql";

    for (const { sql, line } of statements) {
      const createTable = CREATE_TABLE_RE.exec(sql);
      if (createTable) {
        if (createTable[1]) continue;
        const n = normalizeQualifiedName(createTable[2]);
        if (!tables.has(n.key)) tables.set(n.key, { key: n.key, display: n.display, file, line, rlsEnabled: false });
        continue;
      }

      const dropTable = DROP_TABLE_RE.exec(sql);
      if (dropTable) {
        const targetList = dropTable[1].replace(/\s+(?:CASCADE|RESTRICT)\s*$/i, "");
        for (const rawName of targetList.split(",")) {
          const clean = rawName.trim().split(/\s+/)[0];
          if (!clean) continue;
          const n = normalizeQualifiedName(clean);
          tables.delete(n.key);
          for (const pKey of [...policies.keys()]) {
            if (pKey.startsWith(n.key + "::")) policies.delete(pKey);
          }
        }
        continue;
      }

      const alterTable = ALTER_TABLE_RE.exec(sql);
      if (alterTable) {
        const n = normalizeQualifiedName(alterTable[1]);
        const rest = alterTable[2];

        const renameMatch = RENAME_TO_RE.exec(rest);
        if (renameMatch) {
          const existing = tables.get(n.key);
          const origSchema = n.key.split(".")[0];
          const origDisplaySchema = existing && existing.display.includes(".")
            ? existing.display.split(".")[0]
            : (n.hasExplicitSchema ? n.display.split(".")[0] : null);
          const renamed = normalizeQualifiedName(renameMatch[1], origDisplaySchema || origSchema);
          if (existing) {
            tables.delete(n.key);
            tables.set(renamed.key, { ...existing, key: renamed.key, display: renamed.display });
          }
          for (const [pKey, pVal] of [...policies.entries()]) {
            if (pKey.startsWith(n.key + "::")) {
              policies.delete(pKey);
              const suffix = pKey.slice(n.key.length + 2);
              policies.set(renamed.key + "::" + suffix, {
                ...pVal,
                tableKey: renamed.key,
                tableDisplay: renamed.display
              });
            }
          }
          continue;
        }

        if (/\bENABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(rest)) {
          const existing = tables.get(n.key);
          if (existing) existing.rlsEnabled = true;
          else tables.set(n.key, { key: n.key, display: n.display, file, line, rlsEnabled: true });
        } else if (/\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(rest)) {
          const existing = tables.get(n.key);
          if (existing) { existing.rlsEnabled = false; existing.line = line; }
          else tables.set(n.key, { key: n.key, display: n.display, file, line, rlsEnabled: false });
        }
        continue;
      }

      const createPolicy = CREATE_POLICY_RE.exec(sql);
      if (createPolicy) {
        const policyName = unquoteIdent(createPolicy[1]);
        const n = normalizeQualifiedName(createPolicy[2]);
        const clauses = parsePolicyClauses(createPolicy[3]);
        policies.set(n.key + "::" + policyName.toLowerCase(), {
          policyName,
          tableKey: n.key,
          tableDisplay: n.display,
          file,
          line,
          ...clauses
        });
        continue;
      }

      const alterPolicy = ALTER_POLICY_RE.exec(sql);
      if (alterPolicy) {
        const policyName = unquoteIdent(alterPolicy[1]);
        const n = normalizeQualifiedName(alterPolicy[2]);
        const existing = policies.get(n.key + "::" + policyName.toLowerCase());
        if (existing) {
          const rest = alterPolicy[3];
          const updated = parsePolicyClauses(rest);
          if (/\bUSING\s*\(/i.test(rest)) existing.usingTrue = updated.usingTrue;
          if (/\bWITH\s+CHECK\s*\(/i.test(rest)) existing.withCheckTrue = updated.withCheckTrue;
          if (/\bTO\b/i.test(rest)) existing.isServiceRoleOnly = updated.isServiceRoleOnly;
          existing.line = line;
        }
        continue;
      }

      const dropPolicy = DROP_POLICY_RE.exec(sql);
      if (dropPolicy) {
        const policyName = unquoteIdent(dropPolicy[1]);
        const n = normalizeQualifiedName(dropPolicy[2]);
        policies.delete(n.key + "::" + policyName.toLowerCase());
        continue;
      }

      const createFn = CREATE_FUNCTION_RE.exec(sql);
      if (createFn) {
        const kind = createFn[1].toUpperCase();
        const n = normalizeQualifiedName(createFn[2]);
        const headerOnly = stripQuotedBodies(sql);
        functions.set(n.key, {
          key: n.key,
          kind: kind === "PROCEDURE" ? "PROCEDURE" : "FUNCTION",
          display: n.display,
          file,
          line,
          securityDefiner: /\bSECURITY\s+DEFINER\b/i.test(headerOnly),
          hasSearchPath: hasSafeSearchPath(headerOnly)
        });
        continue;
      }

      const alterFn = ALTER_FUNCTION_RE.exec(sql);
      if (alterFn) {
        const n = normalizeQualifiedName(alterFn[2]);
        const existing = functions.get(n.key);
        if (existing) {
          const headerOnly = stripQuotedBodies(sql);
          if (/\bSET\s+search_path\b/i.test(headerOnly)) {
            existing.hasSearchPath = hasSafeSearchPath(headerOnly);
            if (!existing.hasSearchPath) existing.line = line;
          } else if (/\bRESET\s+search_path\b/i.test(headerOnly)) {
            existing.hasSearchPath = false;
            existing.line = line;
          }
          if (/\bSECURITY\s+DEFINER\b/i.test(headerOnly)) {
            existing.securityDefiner = true;
            existing.line = line;
          } else if (/\bSECURITY\s+INVOKER\b/i.test(headerOnly)) {
            existing.securityDefiner = false;
          }
        }
        continue;
      }

      const dropFn = DROP_FUNCTION_RE.exec(sql);
      if (dropFn) {
        const n = normalizeQualifiedName(dropFn[1]);
        functions.delete(n.key);
      }
    }

    const findings = [];
    for (const table of tables.values()) {
      if (!table.rlsEnabled) {
        findings.push({
          severity: "critical",
          file: table.file,
          line: table.line,
          title: 'Table "' + table.display + '" does not have Row Level Security enabled',
          message: 'Table "' + table.display + '" is exposed to public PostgREST queries without ENABLE ROW LEVEL SECURITY.',
          fix: "Run: ALTER TABLE " + table.display + " ENABLE ROW LEVEL SECURITY; and add explicit CREATE POLICY rules."
        });
      }
    }

    for (const policy of policies.values()) {
      if (policy.isServiceRoleOnly) continue;
      if (!policy.usingTrue && !policy.withCheckTrue) continue;
      if (policy.operation === "SELECT") {
        findings.push({
          severity: "info",
          file: policy.file,
          line: policy.line,
          title: 'Public read policy "' + policy.policyName + '" on "' + policy.tableDisplay + '"',
          message: "SELECT policy allows unrestricted reads with USING (true).",
          fix: 'Confirm "' + policy.tableDisplay + '" is meant to be public catalog data; otherwise scope USING (...) to auth.uid().'
        });
      } else {
        findings.push({
          severity: "high",
          file: policy.file,
          line: policy.line,
          title: "Permissive " + policy.operation + ' RLS policy "' + policy.policyName + '" on "' + policy.tableDisplay + '"',
          message: "Write policy allows any caller to mutate rows via USING (true) or WITH CHECK (true).",
          fix: "Replace true with an ownership check such as USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id)."
        });
      }
    }

    for (const fn of functions.values()) {
      if (fn.securityDefiner && !fn.hasSearchPath) {
        const label = fn.kind === "PROCEDURE" ? "procedure" : "function";
        findings.push({
          severity: "high",
          file: fn.file,
          line: fn.line,
          title: "SECURITY DEFINER " + label + ' "' + fn.display + '" lacks safe SET search_path',
          message: label.charAt(0).toUpperCase() + label.slice(1) + " runs with elevated privileges without a safe fixed search_path (avoid pg_temp or $user).",
          fix: "Add SET search_path = '' (or SET search_path = public) to the CREATE OR REPLACE " + fn.kind + " header."
        });
      }
    }

    return findings;
  }

  // --- Secret Scanner (mirrors src/checks/key-exposure.js) ---
  const PLACEHOLDER_RE = /^(?:your[_-]|changeme|change[_-]?me|replace[_-]?me|placeholder|example|dummy|sample|test[_-]?only|todo|tbd|insert[_-]|enter[_-]|add[_-]?your|put[_-]?your|fake[_-]|mock[_-]|redacted|none|null|undefined|x{3,}|y{3,}|z{3,}|\*{3,}|<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\})/i;
  const ENV_REF_RE = /^(?:process\.env\.|import\.meta\.env\.|Deno\.env\.|os\.environ|ENV\[)/;
  const STRIPE_LIVE_RE = new RegExp("\\b(?:" + "sk" + "_live|" + "rk" + "_live)_[A-Za-z0-9]{16,}\\b", "g");
  const STRIPE_WHSEC_RE = new RegExp("\\b" + "wh" + "sec_[A-Za-z0-9]{20,}\\b", "g");
  const AWS_KEY_ID_RE = new RegExp("\\b(?:" + "AK" + "IA|" + "AS" + "IA)[A-Z0-9]{16}\\b", "g");
  const GITHUB_TOKEN_RE = new RegExp(
    "\\b(?:" +
      ["gh" + "p", "gh" + "o", "gh" + "u", "gh" + "s", "gh" + "r"].join("|") +
      "_[A-Za-z0-9]{30,}|" +
      "github" + "_pat_[A-Za-z0-9_]{30,})\\b",
    "g"
  );
  const PRIVATE_KEY_RE = new RegExp("-----BEGIN " + "(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----");
  const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

  const CLIENT_PREFIX = "(?:NEXT_" + "PUBLIC|VI" + "TE|EXPO_" + "PUBLIC)";
  const CLIENT_SECRET_KEYWORD_RE = new RegExp(
    "(?:SEC" + "RET|SERVICE_" + "ROLE|PRIVATE_" + "KEY|WEBHOOK_" + "SECRET|DATABASE_" + "URL)",
    "i"
  );
  // Linear O(n) identifier match (avoids overlapping [A-Z0-9_]* quantifiers); keyword checked in JS.
  const CLIENT_EXPOSED_IDENT_RE = new RegExp("\\b(" + CLIENT_PREFIX + "_[A-Za-z0-9_]+)\\b", "g");
  const CLIENT_EXPOSED_ENV_RE = new RegExp("^\\s*(?:export\\s+)?(" + CLIENT_PREFIX + "_[A-Za-z0-9_]+)\\s*=", "i");
  const CLIENT_EXPOSED_CODE_RE = new RegExp("(?:(?:process\\.env|import\\.meta\\.env|Deno\\.env|env)\\s*(?:\\.\\s*|\\[\\s*['\"`])|Deno\\.env\\.get\\(\\s*['\"`])(" + CLIENT_PREFIX + "_[A-Za-z0-9_]+)\\b", "g");
  const CLIENT_EXPOSED_DESTRUCTURE_RE = /(?:const|let|var)\s*\{([^}]{1,500})\}\s*=\s*(?:process\.env|import\.meta\.env|Deno\.env|env)\b/g;

  const SUPABASE_ROLE_ASSIGN_RE = /\bSUPABASE_SERVICE_ROLE_KEY\s*[:=]\s*['"]?([^\s'"`#,;]{16,})['"]?/i;
  const STRIPE_SECRET_ASSIGN_RE = /\bSTRIPE_SECRET_KEY\s*[:=]\s*['"]?([^\s'"`#,;]{16,})['"]?/i;
  const AWS_SECRET_ASSIGN_RE = /\bAWS_SECRET_ACCESS_KEY\s*[:=]\s*['"]?([A-Za-z0-9/+=]{30,})['"]?/i;
  const DATABASE_URL_RE = /\bpostgres(?:ql)?:\/\/([^:\s'"`]+):([^@\s'"`]+)@([^/\s'"`:?#]+)/gi;

  function maskSecret(val) {
    if (!val || val.length < 20) return "***REDACTED***";
    return val.slice(0, 4) + "***";
  }

  function isPlaceholder(value) {
    if (!value) return true;
    const t = value.trim().replace(/^['"]|['"]$/g, "");
    if (!t || t.length < 4) return true;
    if (ENV_REF_RE.test(t) || PLACEHOLDER_RE.test(t)) return true;
    if (/^(?:your|my|sample|demo|test|example|fake|dummy)[_-]?(?:key|secret|token|password|pwd)/i.test(t)) {
      return true;
    }
    return /^(.)\1{5,}$/.test(t);
  }

  function decodeJwtPayload(token) {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    try {
      const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=");
      return JSON.parse(atob(padded));
    } catch {
      return null;
    }
  }

  function isCommentLine(trimmed) {
    return trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
  }

  function analyzeSecrets(codeText) {
    if (!codeText.trim()) return [];
    const findings = [];
    const file = "snippet";
    const lines = codeText.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;

      const commented = isCommentLine(trimmed);
      let lineHasJwtOrStripe = false;

      if (!commented) {
        const envMatch = CLIENT_EXPOSED_ENV_RE.exec(line);
        if (envMatch && CLIENT_SECRET_KEYWORD_RE.test(envMatch[1])) {
          findings.push({
            severity: "critical",
            file,
            line: lineNum,
            title: "Client-exposed sensitive env variable: " + envMatch[1],
            message: "Public browser prefix exposes a server-only credential in client JavaScript bundles.",
            fix: "Remove the public prefix and read this variable only inside server API routes or Edge Functions."
          });
        } else {
          const seenVars = new Set();
          const pushCodeEnv = function (varName) {
            if (!CLIENT_SECRET_KEYWORD_RE.test(varName) || seenVars.has(varName)) return;
            seenVars.add(varName);
            findings.push({
              severity: "critical",
              file,
              line: lineNum,
              title: "Client-exposed sensitive env reference: " + varName,
              message: "Code accesses a public-prefixed variable containing a server-only secret name.",
              fix: "Move this call to a server-only route and rename the env var without the public prefix."
            });
          };

          CLIENT_EXPOSED_CODE_RE.lastIndex = 0;
          let cm;
          while ((cm = CLIENT_EXPOSED_CODE_RE.exec(line)) !== null) {
            pushCodeEnv(cm[1]);
          }

          CLIENT_EXPOSED_DESTRUCTURE_RE.lastIndex = 0;
          let dm;
          while ((dm = CLIENT_EXPOSED_DESTRUCTURE_RE.exec(line)) !== null) {
            CLIENT_EXPOSED_IDENT_RE.lastIndex = 0;
            let im;
            while ((im = CLIENT_EXPOSED_IDENT_RE.exec(dm[1])) !== null) {
              pushCodeEnv(im[1]);
            }
          }
        }
      }

      STRIPE_LIVE_RE.lastIndex = 0;
      let m;
      while ((m = STRIPE_LIVE_RE.exec(line)) !== null) {
        if (isPlaceholder(m[0])) continue;
        lineHasJwtOrStripe = true;
        findings.push({
          severity: "critical",
          file,
          line: lineNum,
          title: "Hardcoded live Stripe secret key",
          message: "Detected live Stripe secret key (" + maskSecret(m[0]) + ").",
          fix: "Rotate this key in Stripe Dashboard and load it strictly from server environment variables."
        });
      }

      STRIPE_WHSEC_RE.lastIndex = 0;
      while ((m = STRIPE_WHSEC_RE.exec(line)) !== null) {
        if (isPlaceholder(m[0])) continue;
        findings.push({
          severity: "high",
          file,
          line: lineNum,
          title: "Hardcoded Stripe webhook signing secret",
          message: "Detected Stripe webhook secret (" + maskSecret(m[0]) + ").",
          fix: "Move the webhook secret to server environment variables and rotate it if committed."
        });
      }

      AWS_KEY_ID_RE.lastIndex = 0;
      while ((m = AWS_KEY_ID_RE.exec(line)) !== null) {
        if (/EXAMPLE$/i.test(m[0])) continue;
        findings.push({
          severity: "critical",
          file,
          line: lineNum,
          title: "Hardcoded AWS Access Key ID",
          message: "Detected AWS Access Key ID (" + maskSecret(m[0]) + ").",
          fix: "Rotate this IAM key in AWS Console and use IAM roles or secret env vars."
        });
      }

      GITHUB_TOKEN_RE.lastIndex = 0;
      while ((m = GITHUB_TOKEN_RE.exec(line)) !== null) {
        findings.push({
          severity: "critical",
          file,
          line: lineNum,
          title: "Hardcoded GitHub token",
          message: "Detected GitHub token (" + maskSecret(m[0]) + ").",
          fix: "Revoke the token in GitHub Developer Settings and store credentials in a secret manager."
        });
      }

      if (PRIVATE_KEY_RE.test(line)) {
        findings.push({
          severity: "critical",
          file,
          line: lineNum,
          title: "Hardcoded private key header",
          message: "Detected PEM private key header.",
          fix: "Remove the private key from code and rotate the keypair."
        });
      }

      JWT_RE.lastIndex = 0;
      while ((m = JWT_RE.exec(line)) !== null) {
        const payload = decodeJwtPayload(m[0]);
        if (payload && payload.role === "service_role") {
          lineHasJwtOrStripe = true;
          findings.push({
            severity: "critical",
            file,
            line: lineNum,
            title: "Hardcoded Supabase service_role JWT",
            message: "Detected a Supabase service_role JWT (" + maskSecret(m[0]) + ") that bypasses all RLS.",
            fix: "Rotate the Supabase service_role key and store it exclusively on the server."
          });
        }
      }

      if (commented) continue;

      if (!lineHasJwtOrStripe) {
        const supa = SUPABASE_ROLE_ASSIGN_RE.exec(line);
        if (supa && !isPlaceholder(supa[1])) {
          findings.push({
            severity: "critical",
            file,
            line: lineNum,
            title: "Hardcoded SUPABASE_SERVICE_ROLE_KEY",
            message: "Detected hardcoded SUPABASE_SERVICE_ROLE_KEY (" + maskSecret(supa[1]) + ").",
            fix: "Rotate the key in Supabase Project Settings -> API and keep it in server-only env vars."
          });
        }
        const stripe = STRIPE_SECRET_ASSIGN_RE.exec(line);
        if (stripe && !isPlaceholder(stripe[1])) {
          findings.push({
            severity: "critical",
            file,
            line: lineNum,
            title: "Hardcoded STRIPE_SECRET_KEY",
            message: "Detected hardcoded STRIPE_SECRET_KEY (" + maskSecret(stripe[1]) + ").",
            fix: "Store STRIPE_SECRET_KEY in untracked server environment config."
          });
        }
      }

      const awsSecret = AWS_SECRET_ASSIGN_RE.exec(line);
      if (awsSecret && !isPlaceholder(awsSecret[1])) {
        findings.push({
          severity: "critical",
          file,
          line: lineNum,
          title: "Hardcoded AWS_SECRET_ACCESS_KEY",
          message: "Detected hardcoded AWS_SECRET_ACCESS_KEY (" + maskSecret(awsSecret[1]) + ").",
          fix: "Rotate the AWS secret access key and move credentials to IAM roles or environment injection."
        });
      }

      DATABASE_URL_RE.lastIndex = 0;
      while ((m = DATABASE_URL_RE.exec(line)) !== null) {
        const password = m[2];
        const host = m[3].toLowerCase();
        const isLocalHost =
          host === "localhost" ||
          host === "127.0.0.1" ||
          host === "db" ||
          host === "postgres" ||
          host === "host.docker.internal";
        const isDummyPassword =
          isPlaceholder(password) || /^(?:postgres|password|pass|admin|secret|root)$/i.test(password);
        if (!isLocalHost && !isDummyPassword) {
          findings.push({
            severity: "high",
            file,
            line: lineNum,
            title: "Hardcoded remote database URL with credentials",
            message: 'Detected connection string with embedded credentials for host "' + host + '".',
            fix: "Remove the hardcoded connection string, rotate the database password, and inject DATABASE_URL at deploy time."
          });
        }
      }
    }

    return findings;
  }

  function computeScoreAndGrade(findings) {
    const weights = { critical: 25, high: 15, medium: 5, info: 0 };
    const counts = { critical: 0, high: 0, medium: 0, info: 0 };
    let penalty = 0;
    for (const f of findings) {
      counts[f.severity] = (counts[f.severity] || 0) + 1;
      penalty += weights[f.severity] || 0;
    }
    const score = Math.max(0, 100 - penalty);
    let grade = "F";
    if (score >= 90) grade = "A";
    else if (score >= 80) grade = "B";
    else if (score >= 70) grade = "C";
    else if (score >= 60) grade = "D";
    return { score, grade, counts };
  }

  let lastAudit = null;

  function renderAudit() {
    const sqlText = document.getElementById("sql-input").value;
    const codeText = document.getElementById("code-input").value;
    const order = { critical: 0, high: 1, medium: 2, info: 3 };
    const findings = [...analyzeSql(sqlText), ...analyzeSecrets(codeText)].sort(
      (a, b) => order[a.severity] - order[b.severity] || a.line - b.line
    );

    const { score, grade, counts } = computeScoreAndGrade(findings);
    const generatedAt = new Date().toISOString();
    lastAudit = { score, grade, counts, findings, generatedAt };

    const printMeta = document.getElementById("print-meta");
    if (printMeta) {
      printMeta.textContent = "Generated locally at " + generatedAt + " • 100% Client-Side (Zero network uploads)";
    }
    const exportStatus = document.getElementById("export-status");
    if (exportStatus) exportStatus.textContent = "";

    const resultsEl = document.getElementById("results");
    resultsEl.classList.remove("results-hidden");

    const badge = document.getElementById("grade-badge");
    badge.textContent = grade;
    badge.className =
      "grade-badge " +
      (grade === "A" || grade === "B" ? "grade-good" : grade === "C" ? "grade-warn" : "grade-bad");

    document.getElementById("score-text").textContent = score + " / 100";
    document.getElementById("status-text").textContent =
      counts.critical + counts.high === 0
        ? "No critical or high findings detected locally"
        : "Critical or high risk items require fixing before launch";

    const countsBar = document.getElementById("counts-bar");
    countsBar.textContent = "";
    for (const sev of ["critical", "high", "medium", "info"]) {
      const pill = document.createElement("span");
      pill.className = "pill sev-" + sev;
      pill.textContent = sev.toUpperCase() + ": " + counts[sev];
      countsBar.appendChild(pill);
    }

    const container = document.getElementById("findings-container");
    container.textContent = "";

    if (findings.length === 0) {
      const clean = document.createElement("div");
      clean.className = "clean-msg";
      clean.textContent = "Clean! Zero RLS or hardcoded secret issues found in the pasted snippets.";
      container.appendChild(clean);
      return;
    }

    for (const f of findings) {
      const item = document.createElement("div");
      item.className = "finding-item";

      const top = document.createElement("div");
      top.className = "finding-top";

      const sevPill = document.createElement("span");
      sevPill.className = "pill sev-" + f.severity;
      sevPill.textContent = f.severity.toUpperCase();

      const title = document.createElement("strong");
      title.textContent = f.title;

      const loc = document.createElement("span");
      loc.className = "finding-loc";
      loc.textContent = "(" + f.file + ":" + f.line + ")";

      top.appendChild(sevPill);
      top.appendChild(title);
      top.appendChild(loc);

      const msg = document.createElement("p");
      msg.className = "finding-msg";
      msg.textContent = f.message;

      const fix = document.createElement("p");
      fix.className = "finding-fix";
      fix.textContent = "Fix: " + f.fix;

      item.appendChild(top);
      item.appendChild(msg);
      item.appendChild(fix);
      container.appendChild(item);
    }
  }

  function buildSampleData() {
    const fakeHeader = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replace(/=/g, "");
    const fakePayload = btoa(JSON.stringify({ role: "service_role", iss: "supabase" })).replace(/=/g, "");
    const fakeJwt = fakeHeader + "." + fakePayload + ".demoSignature00000000";
    const fakeStripe = ["sk", "live", "sampleDemo99999999999999"].join("_");
    const publicPrefix = "NEXT" + "_PUBLIC_";

    const sampleSql = [
      "-- 1. Table missing ENABLE ROW LEVEL SECURITY",
      "CREATE TABLE public.invoices (",
      "  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),",
      "  user_id uuid NOT NULL,",
      "  amount_cents integer NOT NULL",
      ");",
      "",
      "-- 2. Public catalog table with harmless SELECT policy (info only)",
      "CREATE TABLE public.plans (",
      "  id text PRIMARY KEY,",
      "  name text NOT NULL",
      ");",
      "ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;",
      "CREATE POLICY \"plans_public_read\" ON public.plans FOR SELECT USING (true);",
      "",
      "-- 3. Permissive write policy on profiles",
      "CREATE TABLE public.profiles (id uuid PRIMARY KEY);",
      "ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;",
      "CREATE POLICY \"profiles_any_update\" ON public.profiles FOR UPDATE USING (true);",
      "",
      "-- 4. SECURITY DEFINER function missing SET search_path",
      "CREATE OR REPLACE FUNCTION public.promote_user(uid uuid)",
      "RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$",
      "BEGIN",
      "  UPDATE public.profiles SET id = uid WHERE id = uid;",
      "END;",
      "$$;"
    ].join("\n");

    const sampleCode = [
      "# Exposed to browser bundle!",
      publicPrefix + "SUPABASE_SERVICE_ROLE_KEY=" + fakeJwt,
      "",
      "// Hardcoded live payment key",
      'const stripeKey = "' + fakeStripe + '";'
    ].join("\n");

    return { sampleSql, sampleCode };
  }

  function escapeMarkdownText(val) {
    return String(val == null ? "" : val)
      .replace(/[\r\n]+/g, " ")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/([\\`*_{}[\]()#+\-!|])/g, "\\$1");
  }

  function buildMarkdownScorecard(audit) {
    const lines = [
      "# ShipGuard Security Scorecard",
      "",
      "- **Generated:** " + escapeMarkdownText(audit.generatedAt) + " (100% client-side, zero uploads)",
      "- **Score:** " + audit.score + " / 100",
      "- **Grade:** " + escapeMarkdownText(audit.grade),
      "- **Counts:** Critical: " + audit.counts.critical +
        " | High: " + audit.counts.high +
        " | Medium: " + audit.counts.medium +
        " | Info: " + audit.counts.info,
      "",
      "## Findings",
      ""
    ];

    if (audit.findings.length === 0) {
      lines.push("Clean! Zero RLS or hardcoded secret issues found in the pasted snippets.");
    } else {
      for (const f of audit.findings) {
        const safeFile = String(f.file || "").replace(/[\r\n`]+/g, "");
        lines.push(
          "### [" + f.severity.toUpperCase() + "] " +
          escapeMarkdownText(f.title) +
          " (`" + safeFile + ":" + f.line + "`)"
        );
        lines.push("");
        lines.push(escapeMarkdownText(f.message));
        lines.push("");
        lines.push("**Fix:** " + escapeMarkdownText(f.fix));
        lines.push("");
      }
    }

    lines.push("## Next Steps");
    lines.push("");
    lines.push("- Run full-repo checks locally in CI: `npx git+https://github.com/randysalars/shipguard-cli.git#v0.1.0 scan .`");
    lines.push("- Book fixed-price production hardening: " + BOOKING_URL);
    lines.push("");
    return lines.join("\n");
  }

  document.getElementById("run-btn").addEventListener("click", renderAudit);
  document.getElementById("sample-btn").addEventListener("click", function () {
    const sample = buildSampleData();
    document.getElementById("sql-input").value = sample.sampleSql;
    document.getElementById("code-input").value = sample.sampleCode;
    renderAudit();
  });
  document.getElementById("clear-btn").addEventListener("click", function () {
    document.getElementById("sql-input").value = "";
    document.getElementById("code-input").value = "";
    document.getElementById("results").classList.add("results-hidden");
    const exportStatus = document.getElementById("export-status");
    if (exportStatus) exportStatus.textContent = "";
    lastAudit = null;
  });
  document.getElementById("export-md-btn").addEventListener("click", function () {
    if (!lastAudit) renderAudit();
    const markdown = buildMarkdownScorecard(lastAudit);
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "shipguard-scorecard.md";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
    const exportStatus = document.getElementById("export-status");
    if (exportStatus) exportStatus.textContent = "Downloaded shipguard-scorecard.md";
  });
  document.getElementById("print-btn").addEventListener("click", function () {
    if (!lastAudit) renderAudit();
    window.print();
  });
})();
