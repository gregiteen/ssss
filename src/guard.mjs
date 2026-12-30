/** Static guard for likely direct canonical writes outside approved SSSS adapters. */
import fs from 'node:fs';
import path from 'node:path';

export const APPROVED_REFERENCE_WRITER_FILES = Object.freeze([
  'src/action-authorization.mjs',
  'src/durable-fs.mjs',
  'src/event-recovery.mjs',
  'src/events.mjs',
  'src/file-lock.mjs',
  'src/idempotency.mjs',
  'src/intents.mjs',
  'src/leases.mjs',
  'src/recovery-store.mjs',
  'src/verification-host.mjs',
  'src/vfs.mjs',
]);

const WRITE_PATTERNS = [
  /\bfs\.(?:writeFile|writeFileSync|appendFile|appendFileSync|copyFile|copyFileSync|cp|cpSync|truncate|truncateSync|rm|rmSync|unlink|unlinkSync|rename|renameSync)\s*\(/,
  /\bfs\.open(?:Sync)?\s*\([^,]+,\s*['"`][waxr]*[wax+][waxr+]*['"`]/,
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rename|renameSync)\s*\(/,
  /\bnew\s+DatabaseSync\s*\(/,
  /\b(?:insert|update|delete)\s*\([^)]*\)\s*\.?(?:values|set|where)?\s*\(/,
  /\b(?:INSERT\s+INTO|UPDATE\s+[A-Za-z_][A-Za-z0-9_]*\s+SET|DELETE\s+FROM)\b/,
];

export function detectDirectWrites(root, options = {}) {
  const resolvedRoot = path.resolve(root);
  const strict = Boolean(options.strict);
  const allowInlineApproval = strict ? false : options.allowInlineApproval !== false;
  const approved = (options.approved || []).map((entry) => entry.replaceAll('\\', '/'));
  const approvedFiles = new Set();
  for (const entry of Array.isArray(options.approvedFiles) ? options.approvedFiles : []) {
    if (typeof entry !== 'string' || !entry) continue;
    const resolvedEntry = path.resolve(resolvedRoot, entry.replaceAll('\\', '/'));
    const normalized = path.relative(resolvedRoot, resolvedEntry).split(path.sep).join('/');
    if (!normalized || normalized === '..' || normalized.startsWith('../') || path.isAbsolute(normalized)) continue;
    approvedFiles.add(normalized);
  }
  const include = options.include || /\.(?:[cm]?[jt]sx?)$/;
  const findings = [];
  const stack = [resolvedRoot];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'build') continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) { stack.push(absolute); continue; }
      const relative = path.relative(resolvedRoot, absolute).split(path.sep).join('/');
      if (
        !include.test(relative)
        || approvedFiles.has(relative)
        || approved.some((prefix) => relative === prefix || relative.startsWith(`${prefix}/`))
      ) continue;
      const lines = fs.readFileSync(absolute, 'utf8').split('\n');
      for (const [index, line] of lines.entries()) {
        if (allowInlineApproval && line.includes('ssss-direct-write-approved')) continue;
        if (WRITE_PATTERNS.some((pattern) => pattern.test(line))) findings.push({ file: relative, line: index + 1, source: line.trim() });
      }
    }
  }
  return findings;
}
