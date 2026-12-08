// @vitest-environment node
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error — plain ESM script without declaration file
import { packageExtension, REQUIRED_DIST_FILES, validateDistBundle } from '../../scripts/package-extension.mjs';

const ROOT = process.cwd();
const tempDirs: string[] = [];

function createFixture(options: {
  pkgVersion?: string;
  manifestVersion?: string;
  manifestFormat?: number;
  omitFiles?: string[];
  createDist?: boolean;
} = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'scm-pkg-test-'));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'solveran-cookie-manager', version: options.pkgVersion ?? '0.1.0' }),
  );
  if (options.createDist === false) return dir;

  const distDir = join(dir, 'dist');
  mkdirSync(join(distDir, 'icons'), { recursive: true });
  const omit = new Set(options.omitFiles ?? []);
  for (const rel of REQUIRED_DIST_FILES as string[]) {
    if (omit.has(rel)) continue;
    const full = join(distDir, rel);
    if (rel === 'manifest.json') {
      writeFileSync(
        full,
        JSON.stringify({
          manifest_version: options.manifestFormat ?? 3,
          name: 'Solveran Cookie Manager',
          version: options.manifestVersion ?? '0.1.0',
        }),
      );
    } else {
      writeFileSync(full, `fixture:${rel}`);
    }
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('GitHub Actions CI/CD workflows', () => {
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  const release = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');

  it('ci.yml runs on push/PR to main with read-only permissions and Node 20/22 matrix', () => {
    expect(ci).toContain('branches: [main]');
    expect(ci).toContain('contents: read');
    expect(ci).toContain('node: [20, 22]');
    expect(ci).toContain('npm ci');
    expect(ci).toContain('npm run build');
    expect(ci).toContain('npm test');
    expect(ci).toContain('npx vitest run --sequence.shuffle');
    expect(ci).toContain('node scripts/package-extension.mjs');
    expect(ci).toContain('actions/upload-artifact@v4');
  });

  it('release.yml triggers on v*.*.* tags with contents:write and publishes zip + checksums', () => {
    expect(release).toContain("'v*.*.*'");
    expect(release).toContain('workflow_dispatch:');
    expect(release).toContain('contents: write');
    expect(release).toContain('npm run build');
    expect(release).toContain('npm test');
    expect(release).toContain('npx vitest run --sequence.shuffle');
    expect(release).toContain('node scripts/package-extension.mjs');
    expect(release).toContain('gh release create');
    expect(release).toContain('release/SHA256SUMS.txt');
  });
});

describe('package-extension.mjs', () => {
  it('validates and packages a complete MV3 dist bundle with matching SHA-256 checksum', () => {
    const dir = createFixture({ pkgVersion: '0.1.0', manifestVersion: '0.1.0' });
    const result = packageExtension(dir, 'refs/tags/v0.1.0');
    expect(result.version).toBe('0.1.0');
    expect(result.zipName).toBe('solveran-cookie-manager-v0.1.0.zip');
    expect(existsSync(result.zipPath)).toBe(true);
    expect(existsSync(result.checksumPath)).toBe(true);
    const actualSha = createHash('sha256').update(readFileSync(result.zipPath)).digest('hex');
    expect(result.sha256).toBe(actualSha);
    expect(readFileSync(result.checksumPath, 'utf8')).toBe(`${actualSha}  ${result.zipName}\n`);
  });

  it('accepts bare v-prefixed tags and rejects mismatched release tags', () => {
    const dir = createFixture({ pkgVersion: '1.2.3', manifestVersion: '1.2.3' });
    expect(validateDistBundle(dir, 'v1.2.3').version).toBe('1.2.3');
    expect(() => validateDistBundle(dir, 'v9.9.9')).toThrow(/does not match package\.json version/);
  });

  it('fails when dist/ is missing or incomplete', () => {
    const noDist = createFixture({ createDist: false });
    expect(() => validateDistBundle(noDist)).toThrow(/Missing build directory/);

    const partial = createFixture({ omitFiles: ['themeBoot.js', 'icons/icon128.png'] });
    expect(() => validateDistBundle(partial)).toThrow(/themeBoot\.js, icons\/icon128\.png/);
  });

  it('fails on package.json vs manifest.json version mismatch or non-MV3 manifest', () => {
    const mismatch = createFixture({ pkgVersion: '0.2.0', manifestVersion: '0.1.0' });
    expect(() => validateDistBundle(mismatch)).toThrow(/Version mismatch/);

    const mv2 = createFixture({ manifestFormat: 2 });
    expect(() => validateDistBundle(mv2)).toThrow(/Expected manifest_version 3/);
  });
});
