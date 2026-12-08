#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { scanDirectory } from "../src/scanner.js";
import { formatTerminalReport } from "../src/reporters/terminal.js";
import { formatJsonReport } from "../src/reporters/json.js";
import { formatHtmlReport } from "../src/reporters/html.js";

const pkg = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
);

function printHelp() {
  console.log(`shipguard v${pkg.version}
Offline-first security & production readiness auditor for Next.js, Supabase, and Stripe.

Usage:
  shipguard scan [targetDir] [options]
  shipguard --help
  shipguard --version

Options:
  --format <terminal|json|html>   Output format (default: terminal)
  --out <file>                    Write report output to a file
  --check-registry                Query registry.npmjs.org for dependency checks (disabled by default)
  --booking-url <url>             Customize the CTA link in HTML reports
  --no-fail                       Always exit 0 even when critical/high findings are found
  -h, --help                      Show help
  -v, --version                   Show version
`);
}

function parseCliArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0) {
    return { command: "help" };
  }

  let command = null;
  let targetDir = ".";
  let hasTargetDir = false;
  let format = "terminal";
  let out = null;
  let checkRegistry = false;
  let bookingUrl = null;
  let noFail = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help" || arg === "help") {
      return { command: "help" };
    }
    if (arg === "-v" || arg === "--version" || arg === "version") {
      return { command: "version" };
    }
    if (arg === "scan" && command === null) {
      command = "scan";
      continue;
    }
    if (arg === "--format") {
      format = args[++i];
      if (!format || !["terminal", "json", "html"].includes(format)) {
        throw new Error(`Invalid --format value "${format}". Expected terminal, json, or html.`);
      }
      continue;
    }
    if (arg.startsWith("--format=")) {
      format = arg.slice("--format=".length);
      if (!["terminal", "json", "html"].includes(format)) {
        throw new Error(`Invalid --format value "${format}". Expected terminal, json, or html.`);
      }
      continue;
    }
    if (arg === "--out") {
      out = args[++i];
      if (!out) throw new Error("Missing file path after --out.");
      continue;
    }
    if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
      if (!out) throw new Error("Missing file path after --out=.");
      continue;
    }
    if (arg === "--check-registry") {
      checkRegistry = true;
      continue;
    }
    if (arg === "--booking-url") {
      bookingUrl = args[++i];
      if (!bookingUrl) throw new Error("Missing URL after --booking-url.");
      continue;
    }
    if (arg.startsWith("--booking-url=")) {
      bookingUrl = arg.slice("--booking-url=".length);
      if (!bookingUrl) throw new Error("Missing URL after --booking-url=.");
      continue;
    }
    if (arg === "--no-fail") {
      noFail = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option "${arg}". Run "shipguard --help" for usage.`);
    }
    if (command === "scan" && !hasTargetDir) {
      targetDir = arg;
      hasTargetDir = true;
      continue;
    }
    if (command === null) {
      throw new Error(`Unknown command "${arg}". Expected "scan". Run "shipguard --help" for usage.`);
    }
    throw new Error(`Unexpected argument "${arg}".`);
  }

  if (bookingUrl !== null) {
    let parsedUrl;
    try {
      parsedUrl = new URL(bookingUrl.trim());
    } catch {
      throw new Error(`Invalid --booking-url "${bookingUrl}". Expected a valid https: or mailto: URL.`);
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "mailto:") {
      throw new Error(
        `Invalid --booking-url "${bookingUrl}". Only https: and mailto: URLs are allowed.`
      );
    }
    bookingUrl = parsedUrl.toString();
  }

  return {
    command: command || "scan",
    targetDir,
    format,
    out,
    checkRegistry,
    bookingUrl,
    noFail
  };
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }

  if (parsed.command === "help") {
    printHelp();
    process.exit(0);
  }

  if (parsed.command === "version") {
    console.log(pkg.version);
    process.exit(0);
  }

  try {
    const report = await scanDirectory(parsed.targetDir, {
      version: pkg.version,
      checkRegistry: parsed.checkRegistry
    });

    let output;
    if (parsed.format === "json") {
      output = formatJsonReport(report);
    } else if (parsed.format === "html") {
      output = formatHtmlReport(report, { bookingUrl: parsed.bookingUrl });
    } else {
      output = formatTerminalReport(report);
    }

    if (parsed.out) {
      const outPath = path.resolve(parsed.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, output, "utf8");
      console.log(`ShipGuard ${parsed.format.toUpperCase()} report written to ${outPath}`);
    } else {
      process.stdout.write(output);
    }

    const shouldFail = !parsed.noFail && !report.passed;
    process.exit(shouldFail ? 1 : 0);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }
}

main();
