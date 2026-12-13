import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  StrategyCreator,
  IndicatorPluginDefinition,
  IndicatorPluginEntry,
  StrategyManifest,
  StrategyPluginDefinition,
  StrategyRegistryEntry,
  RegisteredStrategyEntry,
} from '@tradejs/types';
import {
  registerIndicatorEntries,
  resetIndicatorRegistryCache,
} from '@tradejs/core/indicators';
import {
  getTradejsProjectCwd,
  loadTradejsConfig,
  resolvePluginModuleSpecifier,
} from '../tradejsConfig';
import * as tradejsConfig from '../tradejsConfig';

type StrategyRegistryState = {
  strategyCreators: Map<string, StrategyCreator>;
  strategyManifestsMap: Map<string, StrategyManifest>;
  strategyEntriesMap: Map<string, RegisteredStrategyEntry>;
  strategySourcesMap: Map<string, string>;
  strategyModuleResolutions: Map<string, Promise<ResolvedStrategyModuleEntry>>;
  pluginsLoadPromise: Promise<void> | null;
};

interface ResolvedStrategyModuleEntry {
  entry: RegisteredStrategyEntry;
  creator: StrategyCreator;
  source: string;
}

type StrategyRuntimeFactory = (params: {
  strategyName: string;
  defaults: StrategyRegistryEntry['defaults'];
  createCore: StrategyRegistryEntry['createCore'];
  manifest: StrategyManifest;
  detectorKey?: StrategyRegistryEntry['detectorKey'];
  detectorNoSignalSkipReason?: string;
  resolveRegisteredManifest: (name: string) => StrategyManifest | undefined;
}) => StrategyCreator;

type SharedStrategyRegistryState = {
  registryStateByProjectRoot: Map<string, StrategyRegistryState>;
  strategyRuntimeFactory?: StrategyRuntimeFactory;
};

const SHARED_STRATEGY_REGISTRY_KEY =
  '__tradejsNodeSharedStrategyRegistryV1__' as const;

const sharedRegistryScope = globalThis as typeof globalThis & {
  [SHARED_STRATEGY_REGISTRY_KEY]?: SharedStrategyRegistryState;
};

const sharedStrategyRegistry: SharedStrategyRegistryState =
  sharedRegistryScope[SHARED_STRATEGY_REGISTRY_KEY] ??
  (sharedRegistryScope[SHARED_STRATEGY_REGISTRY_KEY] = {
    registryStateByProjectRoot: new Map<string, StrategyRegistryState>(),
  });

const createStrategyRegistryState = (): StrategyRegistryState => ({
  strategyCreators: new Map<string, StrategyCreator>(),
  strategyManifestsMap: new Map<string, StrategyManifest>(),
  strategyEntriesMap: new Map<string, RegisteredStrategyEntry>(),
  strategySourcesMap: new Map<string, string>(),
  strategyModuleResolutions: new Map<
    string,
    Promise<ResolvedStrategyModuleEntry>
  >(),
  pluginsLoadPromise: null,
});

const registryStateByProjectRoot =
  sharedStrategyRegistry.registryStateByProjectRoot;

const getStrategyRegistryState = (
  cwd = getTradejsProjectCwd(),
): {
  projectRoot: string;
  state: StrategyRegistryState;
} => {
  const projectRoot = getTradejsProjectCwd(cwd);
  let state = registryStateByProjectRoot.get(projectRoot);
  if (!state) {
    state = createStrategyRegistryState();
    registryStateByProjectRoot.set(projectRoot, state);
  }

  return {
    projectRoot,
    state,
  };
};

const toUniqueModules = (modules: string[] = []): string[] => [
  ...new Set(modules.map((moduleName) => moduleName.trim()).filter(Boolean)),
];

const getConfiguredPluginModuleNames = async (
  cwd = getTradejsProjectCwd(),
): Promise<{
  strategyModules: string[];
  indicatorModules: string[];
}> => {
  const config = await loadTradejsConfig(cwd);
  if (config.dataProviders?.length)
    await (await import('../dataProviders')).loadDataProviders(cwd);
  return {
    strategyModules: toUniqueModules(config.strategies),
    indicatorModules: toUniqueModules(config.indicators),
  };
};

const extractModuleEntries = <TEntry>(
  moduleExport: unknown,
  key: string,
): TEntry[] | null => {
  if (!moduleExport || typeof moduleExport !== 'object') {
    return null;
  }

  const candidate = moduleExport as Record<string, unknown>;
  if (Array.isArray(candidate[key])) {
    return candidate[key] as TEntry[];
  }

  const defaultExport = candidate.default as
    | Record<string, unknown>
    | undefined;
  if (defaultExport && Array.isArray(defaultExport[key])) {
    return defaultExport[key] as TEntry[];
  }

  return null;
};

const extractStrategyPluginDefinition = (
  moduleExport: unknown,
): StrategyPluginDefinition | null => {
  const strategyEntries = extractModuleEntries<RegisteredStrategyEntry>(
    moduleExport,
    'strategyEntries',
  );
  return strategyEntries ? { strategyEntries } : null;
};

const extractIndicatorPluginDefinition = (
  moduleExport: unknown,
): IndicatorPluginDefinition | null => {
  const indicatorEntries = extractModuleEntries<IndicatorPluginEntry>(
    moduleExport,
    'indicatorEntries',
  );
  return indicatorEntries ? { indicatorEntries } : null;
};

const validateStrategyEntries = (
  moduleName: string,
  entries: readonly RegisteredStrategyEntry[],
  state?: StrategyRegistryState,
) => {
  const issues: string[] = [];
  const names = new Set<string>();
  entries.forEach((entry, index) => {
    const entryPath = `${moduleName}.strategyEntries[${index}]`;
    const strategyName = entry?.manifest?.name;
    if (typeof strategyName !== 'string' || !strategyName.trim()) {
      issues.push(`${entryPath}: manifest.name is required`);
    } else if (
      names.has(strategyName) ||
      state?.strategyEntriesMap.has(strategyName)
    ) {
      issues.push(`${entryPath}: duplicate strategy ${strategyName}`);
    } else {
      names.add(strategyName);
    }
    if (
      !entry ||
      typeof entry !== 'object' ||
      !entry.defaults ||
      typeof entry.defaults !== 'object' ||
      Array.isArray(entry.defaults)
    ) {
      issues.push(`${entryPath}: defaults must be an object`);
    }
    if (typeof entry?.parseConfig !== 'function') {
      issues.push(`${entryPath}: parseConfig is required`);
    }
    if (entry?.kind === 'portfolio') {
      for (const method of [
        'resolveChildren',
        'selectEntries',
        'confirmEntry',
      ] as const) {
        if (typeof entry[method] !== 'function')
          issues.push(`${entryPath}: ${method} is required`);
      }
      const execution = entry.execution;
      if (
        !Number.isSafeInteger(execution?.maxPositions) ||
        execution.maxPositions < 1 ||
        !Number.isFinite(execution.feeRate) ||
        execution.feeRate < 0 ||
        !Number.isFinite(execution.slippageBps) ||
        execution.slippageBps < 0
      ) {
        issues.push(`${entryPath}: invalid portfolio execution settings`);
      }
    } else if (typeof entry?.createCore !== 'function') {
      issues.push(`${entryPath}: createCore is required`);
    }
  });
  return issues;
};

const registerEntries = (
  entries: readonly RegisteredStrategyEntry[],
  source: string,
  state: StrategyRegistryState,
) => {
  for (const entry of entries) {
    const strategyName = entry.manifest.name;
    state.strategyManifestsMap.set(strategyName, entry.manifest);
    state.strategyEntriesMap.set(strategyName, entry);
    state.strategySourcesMap.set(strategyName, source);
    materializeStrategyCreator(strategyName, state);
  }
};

const portfolioCreator =
  (name: string): StrategyCreator =>
  async () => {
    throw new Error(`Strategy ${name} requires the portfolio replay runner`);
  };

const materializeStrategyCreator = (
  strategyName: string,
  state: StrategyRegistryState,
) => {
  if (
    state.strategyCreators.has(strategyName) ||
    !sharedStrategyRegistry.strategyRuntimeFactory
  ) {
    return;
  }

  const entry = state.strategyEntriesMap.get(strategyName);
  if (!entry) return;
  if (entry.kind === 'portfolio') {
    state.strategyCreators.set(strategyName, portfolioCreator(strategyName));
    return;
  }

  state.strategyCreators.set(
    strategyName,
    sharedStrategyRegistry.strategyRuntimeFactory({
      strategyName,
      defaults: entry.defaults,
      createCore: entry.createCore,
      manifest: entry.manifest,
      detectorKey: entry.detectorKey,
      detectorNoSignalSkipReason: entry.detectorNoSignalSkipReason,
      resolveRegisteredManifest: (name) => state.strategyManifestsMap.get(name),
    }),
  );
};

export const setStrategyRuntimeFactory = (factory: StrategyRuntimeFactory) => {
  sharedStrategyRegistry.strategyRuntimeFactory = factory;
  for (const state of registryStateByProjectRoot.values()) {
    for (const strategyName of state.strategyEntriesMap.keys()) {
      materializeStrategyCreator(strategyName, state);
    }
  }
};

const importStrategyPluginModule = async (
  moduleName: string,
  cwd = getTradejsProjectCwd(),
): Promise<unknown> => {
  if (typeof tradejsConfig.importTradejsModule === 'function') {
    return tradejsConfig.importTradejsModule(moduleName, cwd);
  }
  return import(/* webpackIgnore: true */ moduleName);
};

const resolveStrategyModuleEntry = async ({
  strategyName,
  moduleName,
  cwd,
}: {
  strategyName: string;
  moduleName: string;
  cwd: string;
}): Promise<ResolvedStrategyModuleEntry> => {
  const { projectRoot, state } = getStrategyRegistryState(cwd);
  const source = moduleName.trim();
  const resolvedModuleName = resolvePluginModuleSpecifier(source, projectRoot);
  const cacheKey = `${resolvedModuleName}\u0000${strategyName}`;
  const cached = state.strategyModuleResolutions.get(cacheKey);
  if (cached) return cached;

  const resolution = (async () => {
    const moduleExport = await importStrategyPluginModule(
      resolvedModuleName,
      projectRoot,
    );
    const pluginDefinition = extractStrategyPluginDefinition(moduleExport);
    if (!pluginDefinition) {
      throw new Error(`${source}: export { strategyEntries } is missing`);
    }
    const issues = validateStrategyEntries(
      source,
      pluginDefinition.strategyEntries,
    );
    if (issues.length > 0) {
      throw new Error(
        ['Invalid TradeJS strategy module:', ...issues].join('\n'),
      );
    }
    const entry = pluginDefinition.strategyEntries.find(
      (candidate) => candidate.manifest.name === strategyName,
    );
    if (!entry) {
      throw new Error(`${source}: strategy ${strategyName} is missing`);
    }
    const factory = sharedStrategyRegistry.strategyRuntimeFactory;
    if (!factory) {
      throw new Error('Strategy runtime factory is not configured');
    }
    const manifestsByName = new Map(
      pluginDefinition.strategyEntries.map(
        (candidate) => [candidate.manifest.name, candidate.manifest] as const,
      ),
    );
    return {
      entry,
      creator:
        entry.kind === 'portfolio'
          ? portfolioCreator(strategyName)
          : factory({
              strategyName,
              defaults: entry.defaults,
              createCore: entry.createCore,
              manifest: entry.manifest,
              detectorKey: entry.detectorKey,
              detectorNoSignalSkipReason: entry.detectorNoSignalSkipReason,
              resolveRegisteredManifest: (name) =>
                manifestsByName.get(name) ??
                state.strategyManifestsMap.get(name),
            }),
      source,
    };
  })();
  state.strategyModuleResolutions.set(cacheKey, resolution);
  try {
    return await resolution;
  } catch (error) {
    state.strategyModuleResolutions.delete(cacheKey);
    throw error;
  }
};

export const ensureStrategyPluginsLoaded = async (
  cwd = getTradejsProjectCwd(),
): Promise<void> => {
  const { projectRoot, state } = getStrategyRegistryState(cwd);

  if (!state.pluginsLoadPromise) {
    resetIndicatorRegistryCache(projectRoot);

    state.pluginsLoadPromise = (async () => {
      const { strategyModules, indicatorModules } =
        await getConfiguredPluginModuleNames(projectRoot);

      const strategySet = new Set(strategyModules);
      const indicatorSet = new Set(indicatorModules);
      const pluginModuleNames = [
        ...new Set([...strategyModules, ...indicatorModules]),
      ];
      if (!pluginModuleNames.length) {
        return;
      }

      const issues: string[] = [];
      for (const moduleName of pluginModuleNames) {
        try {
          const resolvedModuleName = resolvePluginModuleSpecifier(
            moduleName,
            projectRoot,
          );
          const moduleExport = await importStrategyPluginModule(
            resolvedModuleName,
            projectRoot,
          );
          if (strategySet.has(moduleName)) {
            const pluginDefinition =
              extractStrategyPluginDefinition(moduleExport);
            if (!pluginDefinition) {
              issues.push(
                `${moduleName}: export { strategyEntries } is missing`,
              );
            } else {
              const entryIssues = validateStrategyEntries(
                moduleName,
                pluginDefinition.strategyEntries,
                state,
              );
              issues.push(...entryIssues);
              if (entryIssues.length === 0) {
                registerEntries(
                  pluginDefinition.strategyEntries,
                  moduleName,
                  state,
                );
              }
            }
          }

          if (indicatorSet.has(moduleName)) {
            const indicatorPluginDefinition =
              extractIndicatorPluginDefinition(moduleExport);
            if (!indicatorPluginDefinition) {
              issues.push(
                `${moduleName}: export { indicatorEntries } is missing`,
              );
            } else {
              registerIndicatorEntries(
                indicatorPluginDefinition.indicatorEntries,
                moduleName,
                projectRoot,
              );
            }
          }

          if (!strategySet.has(moduleName) && !indicatorSet.has(moduleName)) {
            issues.push(`${moduleName}: plugin is not declared in config`);
          }
        } catch (error) {
          issues.push(`${moduleName}: failed to import: ${String(error)}`);
        }
      }
      if (issues.length > 0) {
        throw new Error(
          ['Invalid TradeJS plugin catalog:', ...issues].join('\n'),
        );
      }
    })();
  }

  await state.pluginsLoadPromise;
};

export const ensureIndicatorPluginsLoaded = async (
  cwd = getTradejsProjectCwd(),
) => ensureStrategyPluginsLoaded(cwd);

export const getStrategyCreator = async (
  name: string,
  cwd = getTradejsProjectCwd(),
  moduleName?: string,
): Promise<StrategyCreator | undefined> => {
  if (moduleName?.trim()) {
    await ensureStrategyPluginsLoaded(cwd);
    return (
      await resolveStrategyModuleEntry({ strategyName: name, moduleName, cwd })
    ).creator;
  }
  await ensureStrategyPluginsLoaded(cwd);
  const { state } = getStrategyRegistryState(cwd);
  return state.strategyCreators.get(name);
};

export const getStrategyDefaults = async (
  name: string,
  cwd = getTradejsProjectCwd(),
): Promise<StrategyRegistryEntry['defaults'] | undefined> => {
  await ensureStrategyPluginsLoaded(cwd);
  const { state } = getStrategyRegistryState(cwd);
  return state.strategyEntriesMap.get(name)?.defaults;
};

export const getStrategyEntry = async (
  name: string,
  cwd = getTradejsProjectCwd(),
  moduleName?: string,
): Promise<RegisteredStrategyEntry | undefined> => {
  if (moduleName?.trim()) {
    await ensureStrategyPluginsLoaded(cwd);
    return (
      await resolveStrategyModuleEntry({ strategyName: name, moduleName, cwd })
    ).entry;
  }
  await ensureStrategyPluginsLoaded(cwd);
  const { state } = getStrategyRegistryState(cwd);
  return state.strategyEntriesMap.get(name);
};

export const getStrategyPluginSource = async (
  name: string,
  cwd = getTradejsProjectCwd(),
  moduleName?: string,
): Promise<string | undefined> => {
  if (moduleName?.trim()) {
    await ensureStrategyPluginsLoaded(cwd);
    return (
      await resolveStrategyModuleEntry({ strategyName: name, moduleName, cwd })
    ).source;
  }
  await ensureStrategyPluginsLoaded(cwd);
  const { state } = getStrategyRegistryState(cwd);
  return state.strategySourcesMap.get(name);
};

export const getAvailableStrategyNames = async (
  cwd = getTradejsProjectCwd(),
): Promise<string[]> => {
  await ensureStrategyPluginsLoaded(cwd);
  const { state } = getStrategyRegistryState(cwd);
  return [...state.strategyCreators.keys()].sort((a, b) => a.localeCompare(b));
};

export const getRegisteredStrategies = (
  cwd = getTradejsProjectCwd(),
): Record<string, StrategyCreator> => {
  const { state } = getStrategyRegistryState(cwd);
  return Object.fromEntries(state.strategyCreators.entries());
};

export const getRegisteredManifests = (
  cwd = getTradejsProjectCwd(),
): StrategyManifest[] => {
  const { state } = getStrategyRegistryState(cwd);
  return [...state.strategyManifestsMap.values()];
};

const replayStrategyManifests = new AsyncLocalStorage<
  ReadonlyMap<string, StrategyManifest>
>();

export function withReplayStrategyManifests<T>(
  entries: readonly StrategyRegistryEntry[],
  run: () => T,
): T {
  return replayStrategyManifests.run(
    new Map(entries.map(({ manifest }) => [manifest.name, manifest])),
    run,
  );
}

export const getStrategyManifest = (
  name?: string,
  cwd = getTradejsProjectCwd(),
): StrategyManifest | undefined => {
  if (!name) {
    return undefined;
  }

  const { state } = getStrategyRegistryState(cwd);
  return (
    replayStrategyManifests.getStore()?.get(name) ??
    state.strategyManifestsMap.get(name)
  );
};

export const isKnownStrategy = (
  name: string,
  cwd = getTradejsProjectCwd(),
): boolean => {
  const { state } = getStrategyRegistryState(cwd);
  return state.strategyCreators.has(name);
};

export const registerStrategyEntries = (
  entries: readonly RegisteredStrategyEntry[],
  cwd = getTradejsProjectCwd(),
) => {
  const { state } = getStrategyRegistryState(cwd);
  const issues = validateStrategyEntries('runtime', entries, state);
  if (issues.length > 0) {
    throw new Error(['Invalid TradeJS plugin catalog:', ...issues].join('\n'));
  }
  registerEntries(entries, 'runtime', state);
};

export const resetStrategyRegistryCache = (cwd?: string) => {
  const normalizedCwd = String(cwd ?? '').trim();
  if (!normalizedCwd) {
    registryStateByProjectRoot.clear();
    resetIndicatorRegistryCache();
    return;
  }

  const projectRoot = getTradejsProjectCwd(normalizedCwd);
  registryStateByProjectRoot.delete(projectRoot);
  resetIndicatorRegistryCache(projectRoot);
};

export const strategies = new Proxy(
  {},
  {
    get: (_target, property: string | symbol) => {
      if (typeof property !== 'string') {
        return undefined;
      }
      return getStrategyRegistryState().state.strategyCreators.get(property);
    },
    ownKeys: () => {
      return [...getStrategyRegistryState().state.strategyCreators.keys()];
    },
    getOwnPropertyDescriptor: () => ({
      enumerable: true,
      configurable: true,
    }),
  },
) as Record<string, StrategyCreator>;
