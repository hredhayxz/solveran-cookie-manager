import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_DIST_FILES = [
  'manifest.json',
  'popup.html',
  'background.js',
  'themeBoot.js',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
];

/**
 * Validates that the built dist/ directory contains all required MV3 files
 * and that dist/manifest.json version matches package.json (and optional git tag).
 */
export function validateDistBundle(rootDir, expectedTag) {
  const pkgPath = join(rootDir, 'package.json');
  const distDir = join(rootDir, 'dist');
  const manifestPath = join(distDir, 'manifest.json');

  if (!existsSync(distDir)) {
    throw new Error(`Missing build directory: ${distDir}. Run "npm run build" first.`);
  }

  const missing = REQUIRED_DIST_FILES.filter((rel) => !existsSync(join(distDir, rel)));
  if (missing.length > 0) {
    throw new Error(`Incomplete extension bundle in dist/: missing ${missing.join(', ')}`);
  }

  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  if (typeof pkg.version !== 'string' || pkg.version.trim() === '') {
    throw new Error('package.json is missing a valid version string.');
  }
  if (manifest.version !== pkg.version) {
    throw new Error(
      `Version mismatch: package.json has "${pkg.version}" but dist/manifest.json has "${manifest.version}".`,
    );
  }
  if (manifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3, got ${String(manifest.manifest_version)}.`);
  }

  if (expectedTag) {
    const normalizedTag = expectedTag.replace(/^refs\/tags\//, '').replace(/^v/, '');
    if (normalizedTag !== pkg.version) {
      throw new Error(
        `Release tag "${expectedTag}" does not match package.json version "${pkg.version}".`,
      );
    }
  }

  return { version: pkg.version, distDir };
}

/**
 * Packages dist/ into release/solveran-cookie-manager-v<version>.zip and
 * writes release/SHA256SUMS.txt.
 */
export function packageExtension(rootDir, expectedTag) {
  const { version, distDir } = validateDistBundle(rootDir, expectedTag);
  const releaseDir = join(rootDir, 'release');
  mkdirSync(releaseDir, { recursive: true });

  const zipName = `solveran-cookie-manager-v${version}.zip`;
  const zipPath = join(releaseDir, zipName);
  rmSync(zipPath, { force: true });

  execFileSync('zip', ['-r', '-X', '-q', zipPath, '.'], { cwd: distDir });

  const sha256 = createHash('sha256').update(readFileSync(zipPath)).digest('hex');
  const checksumPath = join(releaseDir, 'SHA256SUMS.txt');
  writeFileSync(checksumPath, `${sha256}  ${zipName}\n`, 'utf8');

  return { version, zipName, zipPath, checksumPath, sha256 };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const tagArg = process.env.RELEASE_TAG || process.argv[2] || undefined;
  const result = packageExtension(rootDir, tagArg);
  console.log(`Packaged ${result.zipName} (sha256: ${result.sha256})`);
}
