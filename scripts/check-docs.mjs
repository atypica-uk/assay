import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

const root = process.cwd();
const skipped = new Set(["node_modules", ".git", "dist", "coverage"]);
const markdownFiles = [];
const jsonFiles = [];

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (skipped.has(entry.name)) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".md")) markdownFiles.push(full);
      if (entry.name.endsWith(".json") && !full.includes(`${path.sep}fixtures${path.sep}`)) {
        jsonFiles.push(full);
      }
    }
  }
}

walk(root);
markdownFiles.sort();
jsonFiles.sort();

const errors = [];

function slugify(text) {
  return text
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}

function headingsOf(text) {
  const slugs = new Set();
  const counts = new Map();
  let fence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^```/.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (match === null) continue;
    const base = slugify(match[2] ?? "");
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    slugs.add(count === 0 ? base : `${base}-${count}`);
  }
  return slugs;
}

function linkTarget(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  return trimmed.split(/\s+/)[0] ?? "";
}

for (const file of markdownFiles) {
  const relative = path.relative(root, file);
  const text = readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const anchorsByFile = new Map();
  let fence = false;
  let fenceLanguage = "";
  let fenceStart = 0;
  let fenceLines = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fenceMatch = /^```(.*)$/.exec(line.trim());
    if (fenceMatch !== null) {
      if (!fence) {
        fence = true;
        fenceLanguage = (fenceMatch[1] ?? "").trim().split(/\s+/)[0] ?? "";
        fenceStart = index + 2;
        fenceLines = [];
      } else {
        const content = fenceLines.join("\n").trim();
        if (["json", "yaml", "yml"].includes(fenceLanguage) && content !== "") {
          try {
            if (fenceLanguage === "json") JSON.parse(content);
            else parseYaml(content);
          } catch (error) {
            errors.push(
              `${relative}:${fenceStart} invalid ${fenceLanguage} example: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        fence = false;
        fenceLanguage = "";
        fenceLines = [];
      }
      continue;
    }
    if (fence) {
      fenceLines.push(line);
      continue;
    }

    const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
    for (const match of line.matchAll(linkPattern)) {
      const target = linkTarget(match[1] ?? "");
      if (target === "" || target.startsWith("#")) {
        if (target.startsWith("#") && target.length > 1) {
          if (!anchorsByFile.has(file)) anchorsByFile.set(file, headingsOf(text));
          const fragment = decodeURIComponent(target.slice(1));
          if (!anchorsByFile.get(file).has(fragment)) {
            errors.push(`${relative}:${index + 1} missing anchor "${target}"`);
          }
        }
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
      const hashIndex = target.indexOf("#");
      const rawPath = hashIndex === -1 ? target : target.slice(0, hashIndex);
      const fragment = hashIndex === -1 ? "" : decodeURIComponent(target.slice(hashIndex + 1));
      const pathPart = decodeURIComponent(rawPath.split("?")[0] ?? "");
      const resolved = pathPart === "" ? file : path.resolve(path.dirname(file), pathPart);
      if (!existsSync(resolved)) {
        errors.push(`${relative}:${index + 1} broken link "${target}"`);
        continue;
      }
      if (fragment !== "" && statSync(resolved).isFile() && resolved.endsWith(".md")) {
        if (!anchorsByFile.has(resolved)) {
          anchorsByFile.set(resolved, headingsOf(readFileSync(resolved, "utf8")));
        }
        if (!anchorsByFile.get(resolved).has(fragment)) {
          errors.push(`${relative}:${index + 1} missing anchor "${target}"`);
        }
      }
    }
  }
}

for (const file of jsonFiles) {
  const relative = path.relative(root, file);
  try {
    JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    errors.push(`${relative} invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (errors.length > 0) {
  console.error(`Documentation check failed with ${errors.length} problem(s):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(
  `Documentation check passed: ${markdownFiles.length} markdown files, ${jsonFiles.length} JSON files.`,
);
