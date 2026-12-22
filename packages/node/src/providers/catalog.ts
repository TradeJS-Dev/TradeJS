import {
  isDataParams,
  normalizeProviderNames,
  providerAiFeatures,
  validateDataInputs,
  validateDataProviderPlugin,
} from '@tradejs/core/config';
import { validateAiFeatureDefinitions } from '@tradejs/core/aiFeatures';
import { providerHash } from '@tradejs/infra/dataProviders';
import { readInstalledPackageMetadata } from '../installedPackage';
import type { DataInput, DataSet, StrategyManifest } from '@tradejs/types';
import {
  getTradejsProjectCwd,
  importTradejsModule,
  loadTradejsConfig,
} from '../tradejsConfig';

export type ProviderCatalog = ReadonlyMap<
  string,
  { dataset: DataSet; packageName: string }
>;
const byConfig = new WeakMap<object, Map<string, Promise<ProviderCatalog>>>();
export async function loadDataProviders(
  root = getTradejsProjectCwd(),
): Promise<ProviderCatalog> {
  const cwd = getTradejsProjectCwd(root);
  const config = await loadTradejsConfig(cwd);
  let byRoot = byConfig.get(config);
  if (!byRoot) {
    byRoot = new Map();
    byConfig.set(config, byRoot);
  }
  const existing = byRoot.get(cwd);
  if (existing) return existing;
  const pending = (async () => {
    const catalog = new Map<
      string,
      { dataset: DataSet; packageName: string }
    >();
    const ids = new Set<string>();
    for (const packageName of normalizeProviderNames(config.dataProviders)) {
      const plugin = await importTradejsModule(packageName, cwd);
      validateDataProviderPlugin(plugin, packageName);
      const entry = plugin.dataProviderEntries[0];
      if (ids.has(entry.id)) throw Error('Duplicate data provider ' + entry.id);
      ids.add(entry.id);
      for (const dataset of entry.datasets) {
        if (dataset.kind === 'features')
          validateAiFeatureDefinitions(
            providerAiFeatures(dataset, Object.keys(dataset.fields)),
          );
        catalog.set(dataset.id, { dataset, packageName });
      }
    }
    return catalog;
  })();
  byRoot.set(cwd, pending);
  try {
    return await pending;
  } catch (error) {
    byRoot.delete(cwd);
    throw error;
  }
}

export async function providerScope(root: string) {
  const cwd = getTradejsProjectCwd(root);
  const config = await loadTradejsConfig(cwd);
  return providerHash({ project: config.dataProviderScope ?? cwd });
}

export async function getProviderPackages(
  root: string,
  inputs: readonly DataInput[],
) {
  const catalog = await loadDataProviders(root);
  const result: Record<string, { name: string; version: string }> = {};
  for (const { dataset } of inputs) {
    const entry = catalog.get(dataset);
    if (!entry) throw Error('Unknown provider dataset ' + dataset);
    const { version } = await readInstalledPackageMetadata({
      projectRoot: getTradejsProjectCwd(root),
      packageName: entry.packageName,
      projectPackage: false,
    });
    result[dataset] = { name: entry.packageName, version };
  }
  return result;
}

export interface ResolvedDataInput {
  dataset: DataSet;
  packageName: string;
  input: DataInput;
  fields: string[];
  mappingHash: string;
}
export function resolveDataInputs(
  catalog: ProviderCatalog,
  inputs: readonly DataInput[],
  manifest?: StrategyManifest,
): ResolvedDataInput[] {
  validateDataInputs(inputs);
  return [...inputs]
    .sort((a, b) => a.dataset.localeCompare(b.dataset))
    .map((input) => {
      const entry = catalog.get(input.dataset);
      if (!entry) throw Error('Unknown provider dataset ' + input.dataset);
      const { dataset: ds, packageName } = entry;
      if (
        ds.kind === 'execution' ||
        ds.schemaVersion !== input.schemaVersion ||
        ds.projectionVersion !== input.projectionVersion
      )
        throw Error('Incompatible provider dataset ' + input.dataset);
      const params = ds.parseParams(input.params);
      if (
        !isDataParams(params) ||
        Object.keys(input.params).some((k) => !Object.hasOwn(params, k))
      )
        throw Error('Invalid data provider parameters');
      const declaration = { ...input, params };
      validateDataInputs([declaration]);
      const observing = input.mode === 'observe';
      if (ds.observeOnly && !observing)
        throw Error('Provider dataset only supports observe mode: ' + ds.id);
      const requirements =
        manifest?.contextRequirements?.dataProviders?.filter(
          (r) => r.dataset === input.dataset,
        ) ?? [];
      const requirement = requirements[0];
      if (
        !observing &&
        (requirements.length !== 1 ||
          requirement.schemaVersion !== ds.schemaVersion ||
          requirement.projectionVersion !== ds.projectionVersion ||
          !Array.isArray(requirement.fields) ||
          (ds.kind === 'news' &&
            !manifest?.contextRequirements?.core?.includes('news')))
      )
        throw Error(
          'Undeclared or incompatible data provider ' + input.dataset,
        );
      const fields = observing
        ? ds.kind === 'features'
          ? Object.keys(ds.fields)
          : []
        : [...requirement.fields];
      if (
        new Set(fields).size !== fields.length ||
        (ds.kind === 'features' &&
          (!fields.length ||
            fields.some((k) => !Object.hasOwn(ds.fields, k)))) ||
        (ds.kind === 'news' && fields.length)
      )
        throw Error('Invalid data provider fields ' + ds.id);
      return {
        dataset: ds,
        packageName,
        input: declaration,
        fields: fields.sort(),
        mappingHash: providerHash(
          ds.globalViewOf
            ? { subject: ds.subject, source: ds.globalViewOf }
            : ds.subject,
        ),
      };
    });
}
