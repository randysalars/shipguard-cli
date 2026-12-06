const JSX_HTML_RE = /\.(?:jsx|tsx|html|htm)$/i;

/**
 * Strips HTML comments and <script>/<style> blocks in HTML files while preserving newlines
 * so 1-based line numbers remain accurate.
 */
function maskHtmlNonMarkup(content, isHtml) {
  let out = content.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
  if (isHtml) {
    out = out.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, (m) => m.replace(/[^\n]/g, " "));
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
        i += 4;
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
