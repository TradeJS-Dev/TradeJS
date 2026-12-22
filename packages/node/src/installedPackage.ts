import { readFile } from 'node:fs/promises';
import path from 'node:path';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

interface InstalledPackageMetadata {
  version: string;
  runtimeDependencies: string[];
}

const parseNpmAliasReference = (value: unknown) => {
  if (typeof value !== 'string' || !value.startsWith('npm:')) return null;
  const target = value.slice('npm:'.length);
  const versionSeparator = target.lastIndexOf('@');
  if (versionSeparator <= 0 || versionSeparator === target.length - 1) {
    return null;
  }
  return {
    packageName: target.slice(0, versionSeparator),
    version: target.slice(versionSeparator + 1),
  };
};

const verifyInstalledPackageName = async ({
  projectRoot,
  packageName,
  installedName,
  installedVersion,
  projectPackage,
}: {
  projectRoot: string;
  packageName: string;
  installedName: unknown;
  installedVersion: string;
  projectPackage: boolean;
}) => {
  if (installedName === undefined || installedName === packageName) return;
  if (projectPackage || typeof installedName !== 'string') {
    throw new Error('name is invalid');
  }
  const projectManifest = JSON.parse(
    await readFile(path.join(projectRoot, 'package.json'), 'utf8'),
  ) as { dependencies?: Record<string, unknown> };
  const alias = parseNpmAliasReference(
    projectManifest.dependencies?.[packageName],
  );
  if (
    alias?.packageName !== installedName ||
    alias.version !== installedVersion
  ) {
    throw new Error('name or alias target is invalid');
  }
};

export const readInstalledPackageMetadata = async ({
  projectRoot,
  packageName,
  projectPackage,
}: {
  projectRoot: string;
  packageName: string;
  projectPackage: boolean;
}) => {
  const packageJsonPath = projectPackage
    ? path.join(projectRoot, 'package.json')
    : path.join(
        projectRoot,
        'node_modules',
        ...packageName.split('/'),
        'package.json',
      );
  try {
    const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8')) as {
      name?: unknown;
      version?: unknown;
      dependencies?: unknown;
      peerDependencies?: unknown;
    };
    if (
      typeof packageJson.version !== 'string' ||
      !packageJson.version.trim()
    ) {
      throw new Error('version is invalid');
    }
    await verifyInstalledPackageName({
      projectRoot,
      packageName,
      installedName: packageJson.name,
      installedVersion: packageJson.version,
      projectPackage,
    });
    const dependencyNames = [
      ...(isRecord(packageJson.dependencies)
        ? Object.keys(packageJson.dependencies)
        : []),
      ...(isRecord(packageJson.peerDependencies)
        ? Object.keys(packageJson.peerDependencies)
        : []),
    ];
    return {
      version: packageJson.version,
      runtimeDependencies: [...new Set(dependencyNames)]
        .filter((name) => name.startsWith('@tradejs/'))
        .sort((left, right) => left.localeCompare(right)),
    } satisfies InstalledPackageMetadata;
  } catch (error) {
    throw new Error(
      `Installed package manifest not found for ${packageName}: ${String(error)}`,
    );
  }
};
