const JSX_HTML_RE = /\.(?:jsx|tsx|html|htm)$/i;

function maskPreserveNewlines(str) {
  return str.replace(/[^\n]/g, " ");
}

function maskHtmlComments(content) {
  let out = "";
  let pos = 0;
  while (pos < content.length) {
    const start = content.indexOf("<!--", pos);
    if (start === -1) {
      out += content.slice(pos);
      break;
    }
    out += content.slice(pos, start);
    const end = content.indexOf("-->", start + 4);
    if (end === -1) {
      out += maskPreserveNewlines(content.slice(start));
      break;
    }
    out += maskPreserveNewlines(content.slice(start, end + 3));
    pos = end + 3;
  }
  return out;
}

function maskTagBlocks(content, tagName) {
  const lower = content.toLowerCase();
  const openPrefix = `<${tagName}`;
  const closePrefix = `</${tagName}`;
  let out = "";
  let pos = 0;

  while (pos < content.length) {
    const start = lower.indexOf(openPrefix, pos);
    if (start === -1) {
      out += content.slice(pos);
      break;
    }
    const afterName = lower[start + openPrefix.length];
    if (afterName !== undefined && !/[\s/>]/.test(afterName)) {
      out += content.slice(pos, start + openPrefix.length);
      pos = start + openPrefix.length;
      continue;
    }
    const openEnd = content.indexOf(">", start + openPrefix.length);
    if (openEnd === -1) {
      out += content.slice(pos);
      break;
    }
    if (content[openEnd - 1] === "/") {
      out += content.slice(pos, openEnd + 1);
      pos = openEnd + 1;
      continue;
    }

    let searchFrom = openEnd + 1;
    let closeEnd = -1;
    while (searchFrom < content.length) {
      const closeStart = lower.indexOf(closePrefix, searchFrom);
      if (closeStart === -1) break;
      let idx = closeStart + closePrefix.length;
      while (idx < content.length && /\s/.test(content[idx])) idx++;
      if (content[idx] === ">") {
        closeEnd = idx + 1;
        break;
      }
      searchFrom = closeStart + closePrefix.length;
    }

    out += content.slice(pos, start);
    if (closeEnd === -1) {
      out += maskPreserveNewlines(content.slice(start));
      pos = content.length;
      break;
    }
    out += maskPreserveNewlines(content.slice(start, closeEnd));
    pos = closeEnd;
  }

  return out;
}

/**
 * Strips HTML comments and <script>/<style> blocks in HTML files while preserving newlines
 * so 1-based line numbers remain accurate.
 */
function maskHtmlNonMarkup(content, isHtml) {
  let out = maskHtmlComments(content);
  if (isHtml) {
    out = maskTagBlocks(out, "script");
    out = maskTagBlocks(out, "style");
  }
  return out;
}

/**
 * Extracts <img ...> tag ranges and attribute text safely across multi-line JSX/HTML.
 */
function findImgTags(text) {
  const tags = [];
  const len = text.length;
  let i = 0;
  let line = 1;

  while (i < len) {
    if (text[i] === "<" && /^<img(?=[\s/>])/i.test(text.slice(i, i + 5))) {
      const startLine = line;
      let j = i + 4;
      let innerLine = line;
      let braceDepth = 0;
      let quote = null;
      let closed = false;

      while (j < len) {
        const ch = text[j];
        if (ch === "\n") innerLine++;

        if (quote) {
          if (ch === "\\" && quote !== "`") {
            j += 2;
            continue;
          }
          if (ch === quote) quote = null;
          j++;
          continue;
        }

        if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch;
          j++;
          continue;
        }

        if (ch === "{") {
          braceDepth++;
          j++;
          continue;
        }
        if (ch === "}" && braceDepth > 0) {
          braceDepth--;
          j++;
          continue;
        }

        if (ch === ">" && braceDepth === 0) {
          const attrs = text.slice(i + 4, j).replace(/\/\s*$/, "");
          tags.push({ line: startLine, attrs });
          i = j + 1;
          line = innerLine;
          closed = true;
          break;
        }

        j++;
      }

      if (!closed) {
        break;
      }
      continue;
    }

    if (text[i] === "\n") line++;
    i++;
  }

  return tags;
}

/**
 * Scans a single JSX/TSX/HTML file for <img> tags missing alt or width/height attributes.
 * @param {string} relPath
 * @param {string} content
 * @returns {Array<object>}
 */
export function scanJsxStaticInFile(relPath, content) {
  if (!JSX_HTML_RE.test(relPath)) return [];
  if (!/<img[\s/>]/i.test(content)) return [];

  const isHtml = /\.html?$/i.test(relPath);
  const masked = maskHtmlNonMarkup(content, isHtml);
  const imgTags = findImgTags(masked);
  const findings = [];

  for (const tag of imgTags) {
    const attrs = tag.attrs;
    // Skip dynamic JSX prop spreads where attributes may come from {...props}
    if (/\{\s*\.\.\./.test(attrs)) continue;

    const hasAlt = /\balt(?:\s*=|(?=[\s/>]|$))/i.test(attrs);
    const hasWidth = /\bwidth\s*=/i.test(attrs);
    const hasHeight = /\bheight\s*=/i.test(attrs);

    if (!hasAlt) {
      findings.push({
        ruleId: "jsx/img-missing-alt",
        category: "jsx-static",
        severity: "medium",
        file: relPath,
        line: tag.line,
        title: "<img> element missing alt attribute",
        message: "Static <img> tag lacks an alt attribute, harming screen-reader accessibility and SEO.",
        fix: 'Add a descriptive alt="..." attribute (or alt="" for purely decorative images).'
      });
    }

    if (!hasWidth || !hasHeight) {
      const missing = [!hasWidth ? "width" : null, !hasHeight ? "height" : null]
        .filter(Boolean)
        .join(" and ");
      findings.push({
        ruleId: "jsx/img-missing-dimensions",
        category: "jsx-static",
        severity: "medium",
        file: relPath,
        line: tag.line,
        title: `<img> element missing ${missing} attribute`,
        message: `Static <img> tag is missing explicit ${missing} attribute(s), which can cause Cumulative Layout Shift (CLS).`,
        fix: "Add explicit width and height attributes (or use next/image with intrinsic dimensions)."
      });
    }
  }

  return findings;
}

/**
 * Runs static JSX/TSX/HTML checks across collected files.
 * @param {Array<{ path: string, content: string }>} files
 * @returns {Array<object>}
 */
export function checkJsxStatic(files) {
  const findings = [];
  for (const file of files) {
    findings.push(...scanJsxStaticInFile(file.path, file.content));
  }
  return findings;
}
