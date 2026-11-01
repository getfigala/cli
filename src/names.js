const RESERVED = new Set([
  'www', 'api', 'app', 'admin', 'status', 'mail', 'db', 'cdn', 'cname', 'docs', 'figala', 'getfigala',
]);

const SHAPE = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;

/** Returns a list of problems; an empty list means the project name is acceptable. */
export function projectNameProblems(name) {
  const problems = [];
  if (name.length < 3 || name.length > 24) problems.push('must be 3 to 24 characters');
  if (!SHAPE.test(name)) problems.push('may use a-z, 0-9 and -, must start with a letter and not end with -');
  if (name.includes('--')) problems.push('must not contain --');
  if (RESERVED.has(name)) problems.push('is a reserved name');
  return problems;
}

/** Turns a folder or package name into the closest valid project name, or null if there is none. */
export function suggestProjectName(raw) {
  const cleaned = String(raw)
    .replace(/^@[^/]+\//, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 24)
    .replace(/-+$/, '');
  return projectNameProblems(cleaned).length === 0 ? cleaned : null;
}
