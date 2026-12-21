import type {
  DataProviderPlugin,
  DataSet,
  DataParams,
  DataInput,
  DataBinding,
  AiFeatureDefinition,
} from '@tradejs/types';

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const version = (v: unknown) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const packagePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?plugin-([a-z][a-z0-9-]*)$/;
const datasetPattern = /^[a-z][a-z0-9-]*\.[a-zA-Z][a-zA-Z0-9_]*$/;
const fieldPattern = /^[A-Za-z][A-Za-z0-9_]*$/;
const reserved = /^(prototype|constructor|__proto__)$/i;
export function normalizeProviderNames(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((name) => typeof name !== 'string' || !packagePattern.test(name))
  )
    throw new Error('Invalid dataProviders package name');
  return Array.from(new Set<string>(value));
}
export function isDataParams(v: unknown): v is DataParams {
  return (
    record(v) &&
    Object.entries(v).every(
      ([k, x]) =>
        fieldPattern.test(k) &&
        !reserved.test(k) &&
        (x === null ||
          typeof x === 'string' ||
          typeof x === 'boolean' ||
          (typeof x === 'number' && Number.isFinite(x))),
    )
  );
}
export function validateDataInputs(
  value: unknown,
): asserts value is readonly DataInput[] {
  if (!Array.isArray(value)) throw new Error('Invalid dataInputs');
  const seen = new Set<string>();
  for (const entry of value) {
    if (
      !record(entry) ||
      typeof entry.dataset !== 'string' ||
      !datasetPattern.test(entry.dataset) ||
      seen.has(entry.dataset) ||
      !version(entry.schemaVersion) ||
      !version(entry.projectionVersion) ||
      !['observe', 'required', 'optional'].includes(String(entry.mode)) ||
      typeof entry.mode !== 'string' ||
      Object.keys(entry).some(
        (k) =>
          ![
            'dataset',
            'schemaVersion',
            'projectionVersion',
            'params',
            'mode',
          ].includes(k),
      ) ||
      !isDataParams(entry.params) ||
      Object.keys(entry.params).some((k) =>
        /password|apikey|accessToken|secret|authorization/i.test(k),
      )
    )
      throw new Error('Invalid or duplicate dataInputs binding');
    seen.add(entry.dataset);
  }
}
export function validDataIdentity(
  revision: unknown,
  composition: unknown,
  inputs: unknown,
) {
  if (
    typeof revision !== 'string' ||
    typeof composition !== 'string' ||
    !/^dc[12]:[a-f0-9]{16}$/.test(composition)
  )
    return false;
  return /^sr1:[a-f0-9]{16}$/.test(revision)
    ? inputs === undefined
    : /^sr2:[a-f0-9]{16}$/.test(revision) &&
        composition.startsWith('dc2:') &&
        validDataBindings(inputs);
}

export function validDataBindings(
  value: unknown,
): value is readonly DataBinding[] {
  if (!Array.isArray(value) || !value.length) return false;
  try {
    const inputs = value.map((item) => {
      if (!record(item)) throw Error();
      const {
        packageName,
        packageVersion,
        dependencies,
        fields,
        mappingHash,
        ...input
      } = item;
      if (
        typeof packageName !== 'string' ||
        packagePattern.exec(packageName)?.[1] !==
          String(input.dataset).split('.')[0] ||
        typeof packageVersion !== 'string' ||
        !/^\d+\.\d+\.\d+$/.test(packageVersion) ||
        !record(dependencies) ||
        Object.entries(dependencies).some(
          ([k, v]) =>
            !k.startsWith('@tradejs/') ||
            typeof v !== 'string' ||
            !/^\d+\.\d+\.\d+(?:-beta\.[1-9]\d*)?$/.test(v),
        ) ||
        typeof mappingHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(mappingHash) ||
        !Array.isArray(fields) ||
        new Set(fields).size !== fields.length ||
        fields.some(
          (k) =>
            typeof k !== 'string' || !fieldPattern.test(k) || reserved.test(k),
        )
      )
        throw Error();
      return input;
    });
    validateDataInputs(inputs);
    return true;
  } catch {
    return false;
  }
}
function validResource(resource: unknown) {
  if (!record(resource) || typeof resource.url !== 'string') return false;
  try {
    const url = new URL(resource.url);
    if (
      resource.url.includes('{id}') &&
      (resource.dateRangePath !== undefined ||
        resource.dailyFile !== undefined ||
        resource.url.split('{id}').length !== 2 ||
        !resource.url.split('/').includes('{id}') ||
        /%7[bd]|[\t\n\r]/i.test(resource.url) ||
        !url.pathname.split('/').includes(encodeURIComponent('{id}')))
    )
      return false;
    if (
      url.protocol !== 'https:' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      return false;
  } catch {
    return false;
  }
  if (resource.dateRangePath !== undefined && resource.dateRangePath !== true)
    return false;
  if (
    resource.dailyFile !== undefined &&
    (resource.dailyFile !== true || resource.dateRangePath !== undefined)
  )
    return false;
  if (
    resource.storageHosts !== undefined &&
    (!resource.dailyFile ||
      !Array.isArray(resource.storageHosts) ||
      !resource.storageHosts.every(
        (host) => typeof host === 'string' && /^[a-z0-9.-]+$/.test(host),
      ))
  )
    return false;
  const auth = resource.auth;
  return (
    auth === undefined ||
    (record(auth) &&
      typeof auth.env === 'string' &&
      /^TRADEJS_DATA_[A-Z0-9_]+$/.test(auth.env) &&
      typeof auth.header === 'string' &&
      /^[a-zA-Z0-9-]+$/.test(auth.header) &&
      (auth.prefix === undefined || typeof auth.prefix === 'string'))
  );
}
export function validateDataProviderPlugin(
  value: unknown,
  packageName?: string,
): asserts value is DataProviderPlugin {
  if (
    !record(value) ||
    !Array.isArray(value.dataProviderEntries) ||
    value.dataProviderEntries.length !== 1
  )
    throw new Error('Expected one dataProviderEntries export');
  const entry: unknown = value.dataProviderEntries[0];
  if (
    !record(entry) ||
    entry.apiVersion !== 1 ||
    typeof entry.id !== 'string' ||
    !/^[a-z][a-z0-9-]*$/.test(entry.id) ||
    (packageName && packagePattern.exec(packageName)?.[1] !== entry.id) ||
    !Array.isArray(entry.datasets) ||
    !entry.datasets.length
  )
    throw new Error('Invalid dataProviders entry or apiVersion');
  const ids = new Set<string>();
  for (const ds of entry.datasets as unknown[]) {
    if (
      !record(ds) ||
      typeof ds.id !== 'string' ||
      !datasetPattern.test(ds.id) ||
      !ds.id.startsWith(entry.id + '.') ||
      ids.has(ds.id) ||
      !version(ds.schemaVersion) ||
      !version(ds.projectionVersion) ||
      (ds.kind !== 'features' &&
        ds.kind !== 'news' &&
        ds.kind !== 'execution') ||
      !record(ds.subject) ||
      !['symbol', 'global', 'mapped'].includes(String(ds.subject.kind)) ||
      !version(ds.maxAgeMs) ||
      (ds.schedule !== undefined
        ? ds.schedule !== true ||
          ds.kind !== 'features' ||
          ds.lookbackMs !== 0 ||
          !version(ds.lookaheadMs) ||
          ds.cursorPolicy === 'resume' ||
          ds.globalViewOf !== undefined
        : !version(ds.lookbackMs)) ||
      (ds.revisionHistory !== undefined &&
        (ds.kind !== 'news' || ds.revisionHistory !== true)) ||
      (ds.observeOnly !== undefined && typeof ds.observeOnly !== 'boolean') ||
      (ds.discrete !== undefined &&
        (ds.discrete !== true ||
          ds.kind !== 'features' ||
          ds.dailyGroup !== undefined ||
          ds.schedule !== undefined)) ||
      (ds.immutable !== undefined &&
        (ds.immutable !== true || ds.kind !== 'features')) ||
      (ds.dailyGroup !== undefined &&
        (ds.kind !== 'features' ||
          typeof ds.dailyGroup !== 'string' ||
          !fieldPattern.test(ds.dailyGroup) ||
          Number(ds.lookbackMs) % 86400000 !== 0 ||
          !!ds.lookaheadMs ||
          ds.cursorPolicy === 'resume')) ||
      (ds.globalViewOf !== undefined &&
        (ds.kind !== 'features' ||
          ds.subject.kind !== 'global' ||
          !entry.datasets.some(
            (source: unknown) =>
              record(source) &&
              source.id === ds.globalViewOf &&
              source.schemaVersion === ds.schemaVersion &&
              source.kind === 'features' &&
              record(source.subject) &&
              source.subject.kind === 'mapped' &&
              source.observeOnly === ds.observeOnly &&
              source.dailyGroup === ds.dailyGroup,
          ))) ||
      (ds.lookaheadMs !== undefined &&
        ds.lookaheadMs !== 0 &&
        !version(ds.lookaheadMs)) ||
      (ds.cursorPolicy !== undefined &&
        ds.cursorPolicy !== 'resume' &&
        ds.cursorPolicy !== 'restart') ||
      (ds.replay !== undefined &&
        (ds.kind !== 'execution' || typeof ds.replay !== 'function')) ||
      !record(ds.resources) ||
      !Object.values(ds.resources).every(validResource) ||
      (ds.kind !== 'execution' &&
        Object.values(ds.resources).some((r) => record(r) && r.dailyFile)) ||
      ['project', 'collect', 'parseParams'].some(
        (k) => typeof ds[k] !== 'function',
      )
    )
      throw new Error('Invalid or duplicate dataProviders dataset');
    ids.add(ds.id);
    if (
      ds.subject.kind === 'mapped' &&
      (!Array.isArray(ds.subject.mappings) ||
        ds.subject.mappings.some(
          (m: unknown) =>
            !record(m) ||
            typeof m.symbol !== 'string' ||
            !m.symbol ||
            typeof m.subject !== 'string' ||
            !m.subject ||
            ![m.from, m.to, m.availableAt].every(
              (t) => Number.isSafeInteger(t) && Number(t) >= 0,
            ) ||
            Number(m.from) >= Number(m.to),
        ))
    )
      throw new Error('Invalid dataProviders mappings');
    if (
      ds.kind === 'features' &&
      (!record(ds.fields) ||
        !Object.keys(ds.fields).length ||
        Object.entries(ds.fields).some(
          ([name, f]) =>
            !fieldPattern.test(name) ||
            reserved.test(name) ||
            !record(f) ||
            typeof f.unit !== 'string' ||
            !f.unit.trim() ||
            typeof f.description !== 'string' ||
            !f.description.trim() ||
            !['target', 'benchmark', 'global'].includes(String(f.scope)) ||
            (f.nullable !== undefined && typeof f.nullable !== 'boolean') ||
            (f.ai !== undefined && typeof f.ai !== 'boolean'),
        ))
    )
      throw new Error('Invalid dataProviders fields');
  }
}
export const defineDataProviderPlugin = <T extends DataProviderPlugin>(
  value: T,
): T => {
  validateDataProviderPlugin(value);
  return value;
};

export function providerAiFeatures(
  ds: DataSet,
  fields: readonly string[],
): AiFeatureDefinition[] {
  if (ds.kind !== 'features') return [];
  return fields
    .filter((k) => ds.fields[k]?.ai)
    .map((k) => {
      const f = ds.fields[k];
      return {
        id: 'providers.' + ds.id + '.' + k,
        version: ds.projectionVersion,
        path:
          'additionalIndicators.baseContext.providers.' +
          ds.id +
          '.values.' +
          k,
        source: 'signal',
        role: 'input',
        scope: f.scope,
        unit: f.unit,
        description: f.description,
      };
    });
}
