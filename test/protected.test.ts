import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { isExternalPath, isProtectedPath } from '../src/permissions/protected';

const P = (...parts: string[]) => path.resolve('/repo', ...parts);

describe('isProtectedPath', () => {
  test('protects anything inside .git', () => {
    expect(isProtectedPath(P('.git'))).toBe(true);
    expect(isProtectedPath(P('.git', 'config'))).toBe(true);
    expect(isProtectedPath(P('.git', 'hooks', 'pre-commit'))).toBe(true);
    expect(isProtectedPath(P('packages', 'a', '.git', 'HEAD'))).toBe(true);
  });

  test('protects .argonaut settings files', () => {
    expect(isProtectedPath(P('.argonaut', 'settings.json'))).toBe(true);
    expect(isProtectedPath(P('.argonaut', 'settings.local.jsonc'))).toBe(true);
    expect(isProtectedPath(P('.argonaut', 'settings'))).toBe(true);
    expect(isProtectedPath(P('nested', '.argonaut', 'settings.json'))).toBe(true);
  });

  test('does not protect unrelated .argonaut files', () => {
    expect(isProtectedPath(P('.argonaut', 'agents', 'reviewer.md'))).toBe(false);
    expect(isProtectedPath(P('.argonaut', 'commands', 'ship.md'))).toBe(false);
    expect(isProtectedPath(P('.argonaut', 'skills', 'x', 'SKILL.md'))).toBe(false);
  });

  test('protects hooks directories', () => {
    expect(isProtectedPath(P('.argonaut', 'hooks', 'pre-tool.sh'))).toBe(true);
    expect(isProtectedPath(P('.claude', 'hooks', 'notify.sh'))).toBe(true);
    expect(isProtectedPath(path.resolve('/home/u/.config/argonaut/hooks/x.sh'))).toBe(true);
    expect(isProtectedPath(P('src', 'hooks', 'useThing.ts'))).toBe(false);
  });

  test('protects shell rc files', () => {
    expect(isProtectedPath(path.resolve('/home/u/.bashrc'))).toBe(true);
    expect(isProtectedPath(path.resolve('/home/u/.zshrc'))).toBe(true);
    expect(isProtectedPath(path.resolve('/home/u/.profile'))).toBe(true);
    expect(isProtectedPath(path.resolve('/home/u/.config/fish/config.fish'))).toBe(true);
    expect(isProtectedPath(path.resolve('/home/u/.config/fish/conf.d/aliases.fish'))).toBe(true);
    expect(isProtectedPath(path.resolve('/etc/profile'))).toBe(true);
    expect(isProtectedPath(path.resolve('/etc/profile.d/99-local.sh'))).toBe(true);
    expect(isProtectedPath(path.resolve('/etc/bash.bashrc'))).toBe(true);
    expect(isProtectedPath(path.resolve('/home/u/Documents/Microsoft.PowerShell_profile.ps1'))).toBe(
      true,
    );
  });

  test('does not protect ordinary project files', () => {
    expect(isProtectedPath(P('src', 'math.ts'))).toBe(false);
    expect(isProtectedPath(P('README.md'))).toBe(false);
    expect(isProtectedPath(P('.env'))).toBe(false);
    expect(isProtectedPath(P('src', 'bashrc.ts'))).toBe(false);
  });

  test('protects managed /etc agent config and hooks', () => {
    expect(isProtectedPath(path.resolve('/etc/argonaut/settings.json'))).toBe(true);
    expect(isProtectedPath(path.resolve('/etc/argonaut/hooks/pre-tool.sh'))).toBe(true);
    expect(isProtectedPath(path.resolve('/etc/claude/hooks/notify.sh'))).toBe(true);
  });

  test('protects shell alias files and system csh config', () => {
    expect(isProtectedPath(path.resolve('/home/u/.bash_aliases'))).toBe(true);
    expect(isProtectedPath(path.resolve('/home/u/.zsh_aliases'))).toBe(true);
    expect(isProtectedPath(path.resolve('/etc/csh.cshrc'))).toBe(true);
    expect(isProtectedPath(path.resolve('/etc/csh.login'))).toBe(true);
  });

  test('does not mistake unrelated .ps1 files for PowerShell profiles', () => {
    expect(isProtectedPath(P('src', 'myprofile.ps1'))).toBe(false);
    expect(isProtectedPath(P('src', 'profile.ps1'))).toBe(true);
    expect(isProtectedPath(P('src', 'foo_profile.ps1'))).toBe(true);
  });

  test('protects git config files', () => {
    expect(isProtectedPath(path.resolve('/home/u/.gitconfig'))).toBe(true);
    expect(isProtectedPath(P('.gitmodules'))).toBe(true);
    expect(isProtectedPath(path.resolve('/home/u/.config/git/config'))).toBe(true);
  });

  test('normalizes dot segments and separators', () => {
    expect(isProtectedPath('/repo/.git/../src/a.ts')).toBe(false);
    expect(isProtectedPath('/repo/src/../.git/config')).toBe(true);
    expect(isProtectedPath('C:\\repo\\.git\\config')).toBe(true);
    expect(isProtectedPath('/repo/.GIT/config')).toBe(true);
  });

  test('handles empty and degenerate input', () => {
    expect(isProtectedPath('')).toBe(false);
    expect(isProtectedPath('/')).toBe(false);
    expect(isProtectedPath('.')).toBe(false);
  });
});

describe('isExternalPath', () => {
  const project = path.resolve('/repo');

  test('paths inside the project are not external', () => {
    expect(isExternalPath(path.resolve('/repo/src/a.ts'), project, [])).toBe(false);
    expect(isExternalPath(project, project, [])).toBe(false);
  });

  test('paths outside the project are external', () => {
    expect(isExternalPath(path.resolve('/other/a.ts'), project, [])).toBe(true);
    expect(isExternalPath(path.resolve('/repo-sibling/a.ts'), project, [])).toBe(true);
    expect(isExternalPath(path.resolve('/repo/../elsewhere'), project, [])).toBe(true);
  });

  test('addDirs extend the allowed roots', () => {
    const extra = path.resolve('/shared');
    expect(isExternalPath(path.resolve('/shared/lib/x.ts'), project, [extra])).toBe(false);
    expect(isExternalPath(path.resolve('/sharedish/x.ts'), project, [extra])).toBe(true);
    expect(isExternalPath(path.resolve('/shared/lib/x.ts'), project, [])).toBe(true);
  });

  test('multiple addDirs are all honored', () => {
    const dirs = [path.resolve('/a'), path.resolve('/b')];
    expect(isExternalPath(path.resolve('/a/f'), project, dirs)).toBe(false);
    expect(isExternalPath(path.resolve('/b/f'), project, dirs)).toBe(false);
    expect(isExternalPath(path.resolve('/c/f'), project, dirs)).toBe(true);
  });

  test('nested addDir inside project is redundant but harmless', () => {
    expect(isExternalPath(path.resolve('/repo/sub/f'), project, [path.resolve('/repo/sub')])).toBe(
      false,
    );
  });

  test('relative inputs are resolved against cwd', () => {
    const rel = 'src/a.ts';
    expect(isExternalPath(rel, process.cwd(), [])).toBe(false);
  });
});
