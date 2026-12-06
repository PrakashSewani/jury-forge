// The Claude Code files are thin wrappers over the shared sources, so the two cannot drift
// (AGENTS.md; CLAUDE.md). Every role in `.pi/agents/` and every skill in `.agents/skills/` has a
// wrapper with the same name and description, a Claude tool list that matches the role's, and a link
// to its source that resolves. `CLAUDE.md` imports `AGENTS.md`.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');

function frontmatter(text: string): Record<string, string> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (match?.[1] === undefined) throw new Error('no frontmatter');
  return Object.fromEntries(
    match[1].split('\n').map((line) => {
      const at = line.indexOf(': ');
      return [line.slice(0, at), line.slice(at + 2)];
    }),
  );
}

/** Pi's tool names to Claude Code's. */
const TOOLS: Record<string, string> = {
  read: 'Read',
  grep: 'Grep',
  find: 'Glob',
  ls: 'Glob',
  write: 'Write',
  edit: 'Edit',
  bash: 'Bash',
};

function links(text: string): string[] {
  return [...text.matchAll(/\]\(([^)]+\.md)\)/g)].map((m) => m[1] as string);
}

describe('agents', () => {
  const roles = readdirSync(join(root, '.pi/agents'))
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .map((f) => f.replace(/\.md$/, ''));

  it('has roles to wrap', () => {
    expect(roles.length).toBeGreaterThanOrEqual(9);
  });

  it.each(roles)('%s has a Claude Code wrapper that agrees with its source', (role) => {
    const wrapperPath = `.claude/agents/${role}.md`;
    expect(existsSync(join(root, wrapperPath)), `${wrapperPath} is missing`).toBe(true);
    const source = frontmatter(read(`.pi/agents/${role}.md`));
    const wrapper = frontmatter(read(wrapperPath));
    expect(wrapper['name']).toBe(source['name']);
    expect(wrapper['description']).toBe(source['description']);
    const expected = [
      ...new Set((source['tools'] as string).split(',').map((t) => TOOLS[t.trim()] as string)),
    ];
    expect(wrapper['tools']?.split(',').map((t) => t.trim())).toEqual(expected);
    for (const link of links(read(wrapperPath))) {
      expect(existsSync(resolve(dirname(join(root, wrapperPath)), link)), link).toBe(true);
    }
  });

  it('has no wrapper without a source', () => {
    for (const file of readdirSync(join(root, '.claude/agents'))) {
      expect(roles).toContain(file.replace(/\.md$/, ''));
    }
  });
});

describe('skills', () => {
  const skills = readdirSync(join(root, '.agents/skills'));

  it.each(skills)('%s has a Claude Code wrapper that agrees with its source', (skill) => {
    const wrapperPath = `.claude/skills/${skill}/SKILL.md`;
    expect(existsSync(join(root, wrapperPath)), `${wrapperPath} is missing`).toBe(true);
    const source = frontmatter(read(`.agents/skills/${skill}/SKILL.md`));
    const wrapper = frontmatter(read(wrapperPath));
    expect(wrapper['name']).toBe(source['name']);
    expect(wrapper['description']).toBe(source['description']);
    for (const link of links(read(wrapperPath))) {
      expect(existsSync(resolve(dirname(join(root, wrapperPath)), link)), link).toBe(true);
    }
  });

  it('has no wrapper without a source', () => {
    for (const skill of readdirSync(join(root, '.claude/skills'))) {
      expect(skills).toContain(skill);
    }
  });
});

describe('CLAUDE.md', () => {
  it('imports AGENTS.md first, and names real commands and files', () => {
    const text = read('CLAUDE.md');
    expect(text.startsWith('@AGENTS.md\n')).toBe(true);
    const pinned = (JSON.parse(read('package.json')) as { packageManager: string }).packageManager;
    expect(text).toContain(pinned.replace('pnpm@', 'pnpm@'));
    for (const path of [
      'docs/delivery/status.md',
      'docs/delivery/implementation-plan.md',
      '.dependency-cruiser.cjs',
    ]) {
      expect(text).toContain(path);
      expect(existsSync(join(root, path)), path).toBe(true);
    }
  });

  it('is private to the repo: local Claude settings are ignored', () => {
    const ignore = read('.gitignore');
    expect(ignore).toContain('.claude/settings.local.json');
  });
});
