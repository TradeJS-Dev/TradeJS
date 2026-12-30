import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(__dirname, '../..');
const readWorkflow = (name: string) =>
  fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8');

const validateProjectCohort = (dependencies: Record<string, string>) => {
  const workflow = readWorkflow('promote-release.yml');
  const script = workflow.match(
    /PROJECT_PACKAGE_JSON=.*node <<'NODE'\n([\s\S]*?)\n\s+NODE/,
  )?.[1];
  if (!script) throw new Error('Missing Project cohort validation script');
  vm.runInNewContext(script, {
    process: {
      env: {
        PROJECT_PACKAGE_JSON: JSON.stringify({ dependencies }),
        INPUT_BETA_VERSION: '3.1.31-beta.367',
      },
    },
  });
};

const frameworkPackageNames = [
  '@tradejs/types',
  '@tradejs/infra',
  '@tradejs/core',
  '@tradejs/node',
  '@tradejs/indicators',
  '@tradejs/connectors',
  '@tradejs/cli',
  '@tradejs/app',
  'create-tradejs',
];

describe('production promotion package cohort', () => {
  it('accepts a framework beta alongside independently versioned packages', () => {
    const dependencies = Object.fromEntries(
      frameworkPackageNames.map((name) => [name, '3.1.31-beta.367']),
    );
    expect(() =>
      validateProjectCohort({
        ...dependencies,
        '@tradejs/base': '3.1.9',
        '@tradejs/strategy-kit': '3.0.7',
        '@tradejs/strategy-pooled-risk': '0.1.2',
        '@tradejs/plugin-cryptohftdata': '0.1.1',
        '@tradejs/future-independent-package': '1.0.0',
      }),
    ).not.toThrow();
  });

  it.each(frameworkPackageNames)('rejects a mismatched %s version', (name) => {
    expect(() =>
      validateProjectCohort({
        '@tradejs/core': '3.1.31-beta.367',
        [name]: '3.1.30',
      }),
    ).toThrow(/Project does not pin 3\.1\.31-beta\.367/);
  });

  it('rejects a Project with only independent packages', () => {
    expect(() =>
      validateProjectCohort({ '@tradejs/plugin-cryptohftdata': '0.1.1' }),
    ).toThrow(/Project has no framework package cohort/);
  });
});
