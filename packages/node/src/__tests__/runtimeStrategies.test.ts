const runtimeConfig = {
  deployments: {
    production: {
      label: 'Production',
      connectorName: 'bybit',
      accountId: 'bybit-main',
      strategies: {
        DoubleTap: {
          enabled: true,
          selection: { tickers: ['BTCUSDT', 'ETHUSDT'] },
          config: {
            INTERVAL: '15',
            UNIVERSE: 'crypto',
            POLICY_PROFILE_ID: 'crypto',
            MAX_LOSS_VALUE: 1,
          },
        },
      },
    },
  },
};

describe('Git-owned runtime strategy resolver', () => {
  const mockLoadTradejsConfig = jest.fn(
    async (): Promise<any> => ({
      runtime: runtimeConfig,
    }),
  );
  const mockGetRuntimeControls = jest.fn(
    async (): Promise<any> => ({
      schema: 'tradejs-runtime-controls/v1',
      deployments: {},
    }),
  );

  beforeEach(() => {
    jest.resetModules();
    mockLoadTradejsConfig.mockClear();
    mockGetRuntimeControls.mockClear();
    jest.doMock('node:fs/promises', () => ({
      readFile: jest.fn(async (filePath: string) => {
        if (filePath.endsWith('runtime-package-manifest.json')) {
          return JSON.stringify({
            schema: 'tradejs-runtime-package-manifest/v1',
            projectSha: 'a'.repeat(40),
            packages: {
              '@tradejs/strategy-double-tap': '3.2.0',
              '@tradejs/node': '3.2.0',
            },
          });
        }
        if (
          filePath.endsWith(
            'node_modules/@tradejs/strategy-double-tap/package.json',
          )
        ) {
          return JSON.stringify({
            name: '@tradejs/strategy-double-tap',
            version: '3.2.0',
          });
        }
        if (filePath.endsWith('node_modules/@tradejs/node/package.json')) {
          return JSON.stringify({ name: '@tradejs/node', version: '3.2.0' });
        }
        throw new Error('not found');
      }),
    }));
    jest.doMock('../tradejsConfig', () => ({
      loadTradejsConfig: mockLoadTradejsConfig,
    }));
    jest.doMock('@tradejs/infra/runtimeControls', () => ({
      getRuntimeControls: mockGetRuntimeControls,
    }));
    jest.doMock('@tradejs/infra/tradingAccounts', () => ({
      resolveTradingAccount: jest.fn(async () => ({ id: 'bybit-main' })),
    }));
    jest.doMock('../strategy', () => ({
      getStrategyEntry: jest.fn(async () => ({
        parseConfig: (config: Record<string, unknown>) => ({
          MAX_LOSS_VALUE: 10,
          ...config,
        }),
      })),
      getStrategyCreator: jest.fn(async () => jest.fn()),
      getStrategyPluginSource: jest.fn(
        async () => '@tradejs/strategy-double-tap',
      ),
    }));
  });

  it('binds a real catalog declaration to the installed package and exact host peer', async () => {
    const runtime = structuredClone(runtimeConfig);
    const dataset = 'demo.flow';
    Object.assign(runtime.deployments.production.strategies.DoubleTap, {
      dataInputs: [
        {
          dataset,
          schemaVersion: 1,
          projectionVersion: 1,
          mode: 'observe',
          params: {},
        },
      ],
    });
    const packageName = '@tradejs/plugin-demo';
    const host = '@tradejs/node';
    const loadTradejsConfig = async () => ({
      runtime,
      dataProviders: [packageName],
    });
    const collect = jest.fn();
    jest.doMock('../tradejsConfig', () => ({
      loadTradejsConfig,
      getTradejsProjectCwd: (root: string) => root,
      importTradejsModule: async () => ({
        dataProviderEntries: [
          {
            id: 'demo',
            apiVersion: 1,
            datasets: [
              {
                id: dataset,
                kind: 'features',
                schemaVersion: 1,
                projectionVersion: 1,
                subject: { kind: 'global' },
                maxAgeMs: 1,
                lookbackMs: 1,
                fields: {
                  usd: { unit: 'USD', scope: 'global', description: 'Balance' },
                },
                resources: {},
                parseParams: () => ({ days: 28 }),
                collect,
                project: jest.fn(),
              },
            ],
          },
        ],
      }),
    }));
    const versions: Record<string, string> = {
      [packageName]: '1.0.0',
      '@tradejs/strategy-double-tap': '3.2.0',
      [host]: '3.2.0',
    };
    let installed = '1.0.0';
    jest.doMock('node:fs/promises', () => ({
      readFile: async (file: string) => {
        if (file.endsWith('runtime-package-manifest.json'))
          return JSON.stringify({
            schema: 'tradejs-runtime-package-manifest/v1',
            projectSha: 'a'.repeat(40),
            packages: versions,
          });
        const name = file
          .split('node_modules/')[1]
          .replace('/package.json', '');
        return JSON.stringify(
          name === packageName
            ? { name, version: installed, peerDependencies: { [host]: '^3' } }
            : { name, version: versions[name] },
        );
      },
    }));
    const { resolveRuntimeComposition } = await import('../runtimeStrategies');
    const resolve = () =>
      resolveRuntimeComposition({ projectRoot: '/tmp/test-project' });
    const deployment = (await resolve()).deployments[0];
    expect(deployment.deploymentCompositionId).toMatch(/^dc2:/);
    expect(deployment.strategies[0].dataInputs).toEqual([
      expect.objectContaining({
        dataset,
        params: { days: 28 },
        fields: ['usd'],
        packageVersion: installed,
        dependencies: { [host]: '3.2.0' },
      }),
    ]);
    expect(collect).not.toHaveBeenCalled();
    installed = '1.0.1';
    await expect(resolve()).rejects.toThrow('manifest mismatch');
  });
  it('versions only provider consumers and mixed compositions', async () => {
    const {
      computeStrategyRevision,
      computeDeploymentCompositionId,
      verifyRuntimeDeclaration,
    } = await import('../runtimeStrategies');
    const base = {
      strategyName: 'Demo',
      strategyPackage: '@tradejs/strategy-demo',
      strategyPackageVersion: '1.0.0',
      strategyDependencyVersions: {},
      runtimePackageVersion: '3.2.0',
      strategyConfig: {},
    };
    const input = {
      dataset: 'demo.flow',
      mode: 'required' as const,
      schemaVersion: 1,
      projectionVersion: 1,
      fields: ['usd'],
      mappingHash: 'a'.repeat(64),
      dependencies: {},
      packageName: 'plugin-demo',
      packageVersion: '1.0.0',
      params: { days: 30 },
    };
    const revision = computeStrategyRevision({ ...base, dataInputs: [input] });
    const old = computeStrategyRevision(base);
    expect(old).toBe(computeStrategyRevision({ ...base, dataInputs: [] }));
    expect(revision).toMatch(/^sr2:/);
    for (const changes of [
      { mode: 'observe' as const },
      { packageVersion: '1.0.1' },
      { params: { days: 3 } },
      { mappingHash: 'b'.repeat(64) },
    ])
      expect(
        computeStrategyRevision({
          ...base,
          dataInputs: [{ ...input, ...changes }],
        }),
      ).not.toBe(revision);
    expect(
      computeDeploymentCompositionId({
        deploymentId: 'test',
        accountId: 'test',
        provider: 'bybit',
        connectorName: 'bybit',
        enabled: true,
        strategies: [
          { strategyName: 'A', strategyRevision: old, enabled: true },
          { strategyName: 'B', strategyRevision: revision, enabled: true },
        ],
      }),
    ).toMatch(/^dc2:/);
    const config = structuredClone(runtimeConfig);
    Object.assign(config.deployments.production.strategies.DoubleTap, {
      dataInputs: [input],
    });
    expect(() => verifyRuntimeDeclaration(config)).toThrow('dataInputs');
  });
  it('loads deployments from tradejs.config and applies an optional pause override', async () => {
    mockGetRuntimeControls.mockResolvedValueOnce({
      schema: 'tradejs-runtime-controls/v1',
      deployments: {
        production: {
          DoubleTap: {
            entriesPaused: true,
            updatedAt: '2026-08-19T10:00:00.000Z',
            updatedBy: 'root',
          },
        },
      },
    });
    const { listRuntimeDeployments } = await import('../runtimeStrategies');

    await expect(
      listRuntimeDeployments({ userName: 'root', projectRoot: '/project' }),
    ).resolves.toEqual([
      expect.objectContaining({
        id: 'production',
        provider: 'bybit',
        strategies: [
          {
            strategyName: 'DoubleTap',
            strategyRevision: expect.stringMatching(/^sr1:[a-f0-9]{16}$/),
            enabled: true,
            controlState: 'entries_paused',
            selection: { tickers: ['BTCUSDT', 'ETHUSDT'] },
          },
        ],
      }),
    ]);
  });

  it('uses only the strategy config declared in tradejs.config', async () => {
    const { loadResolvedRuntimeStrategies } = await import(
      '../runtimeStrategies'
    );
    const [resolved] = await loadResolvedRuntimeStrategies({
      userName: 'root',
      projectRoot: '/project',
      deploymentId: 'production',
    });

    expect(resolved).toEqual(
      expect.objectContaining({
        strategyName: 'DoubleTap',
        strategyRevision: expect.stringMatching(/^sr1:[a-f0-9]{16}$/),
        deploymentCompositionId: expect.stringMatching(/^dc1:[a-f0-9]{16}$/),
        controlState: 'active',
        interval: '15',
        universe: 'crypto',
        accountId: 'bybit-main',
        strategyPackage: '@tradejs/strategy-double-tap',
        strategyPackageVersion: '3.2.0',
        runtimePackageVersion: '3.2.0',
        selection: { tickers: ['BTCUSDT', 'ETHUSDT'] },
        strategyConfig:
          runtimeConfig.deployments.production.strategies.DoubleTap.config,
        sourceStrategyConfig:
          runtimeConfig.deployments.production.strategies.DoubleTap.config,
      }),
    );
    expect(resolved).not.toHaveProperty('releaseVersion');
  });

  it.each(['portfolio', 'candle'] as const)(
    'accepts empty deployment config only for a portfolio plugin (%s)',
    async (kind) => {
      mockLoadTradejsConfig.mockResolvedValueOnce({
        runtime: {
          deployments: {
            production: {
              ...runtimeConfig.deployments.production,
              strategies: { DoubleTap: { enabled: true, config: {} } },
            },
          },
        },
      });
      jest.doMock('../strategy', () => ({
        getStrategyEntry: jest.fn(async () => ({
          kind,
          parseConfig: () => ({
            INTERVAL: '15',
            UNIVERSE: 'crypto',
            MAX_LOSS_VALUE: 10,
          }),
        })),
        getStrategyCreator: jest.fn(async () => jest.fn()),
        getStrategyPluginSource: jest.fn(
          async () => '@tradejs/strategy-double-tap',
        ),
      }));
      const { resolveRuntimeComposition } = await import(
        '../runtimeStrategies'
      );
      const composition = resolveRuntimeComposition({
        projectRoot: '/project',
      });
      if (kind === 'portfolio') {
        await expect(composition).resolves.toMatchObject({
          deployments: [
            {
              strategies: [
                {
                  interval: '15',
                  universe: 'crypto',
                  strategyName: 'DoubleTap',
                },
              ],
            },
          ],
        });
      } else {
        await expect(composition).rejects.toThrow(
          'Invalid runtime strategy declaration',
        );
      }
    },
  );

  it('loads a strategy from an exact package alias', async () => {
    const moduleName = '@tradejs/strategy-double-tap-forward';
    mockLoadTradejsConfig.mockResolvedValueOnce({
      runtime: {
        deployments: {
          forward: {
            ...runtimeConfig.deployments.production,
            label: 'Forward',
            strategies: {
              DoubleTap: {
                ...runtimeConfig.deployments.production.strategies.DoubleTap,
                module: moduleName,
                generation: 'candidate',
              },
            },
          },
        },
      },
    });
    jest.doMock('node:fs/promises', () => ({
      readFile: jest.fn(async (filePath: string) => {
        if (filePath.endsWith('runtime-package-manifest.json')) {
          return JSON.stringify({
            schema: 'tradejs-runtime-package-manifest/v1',
            projectSha: 'a'.repeat(40),
            packages: {
              [moduleName]: '3.2.1',
              '@tradejs/node': '3.2.0',
            },
          });
        }
        if (
          filePath.endsWith(
            'node_modules/@tradejs/strategy-double-tap-forward/package.json',
          )
        ) {
          return JSON.stringify({
            name: '@tradejs/strategy-double-tap',
            version: '3.2.1',
          });
        }
        if (filePath === '/project/package.json') {
          return JSON.stringify({
            dependencies: {
              [moduleName]: 'npm:@tradejs/strategy-double-tap@3.2.1',
            },
          });
        }
        if (filePath.endsWith('node_modules/@tradejs/node/package.json')) {
          return JSON.stringify({ name: '@tradejs/node', version: '3.2.0' });
        }
        throw new Error('not found');
      }),
    }));
    const closedMarket = {
      lookbackBars: 12,
      everyBars: 4,
      includes: () => true,
      select: async () => null,
    };
    const getStrategyEntry = jest.fn(async () => ({
      manifest: { name: 'DoubleTap', closedMarket },
      parseConfig: (config: Record<string, unknown>) => config,
    }));
    const getStrategyCreator = jest.fn(async () => jest.fn());
    const getStrategyPluginSource = jest.fn(async () => moduleName);
    jest.doMock('../strategy', () => ({
      getStrategyEntry,
      getStrategyCreator,
      getStrategyPluginSource,
    }));
    const { getRuntimeStrategyPackageMetadata, loadResolvedRuntimeStrategies } =
      await import('../runtimeStrategies');

    const [resolved] = await loadResolvedRuntimeStrategies({
      userName: 'root',
      projectRoot: '/project',
      deploymentId: 'forward',
    });

    expect(resolved).toMatchObject({
      strategyName: 'DoubleTap',
      strategyModule: moduleName,
      strategyPackage: moduleName,
      strategyPackageVersion: '3.2.1',
      generation: 'candidate',
    });
    expect(resolved.closedMarket).toBe(closedMarket);
    expect(getStrategyEntry).toHaveBeenCalledWith(
      'DoubleTap',
      '/project',
      moduleName,
    );
    expect(getStrategyCreator).toHaveBeenCalledWith(
      'DoubleTap',
      '/project',
      moduleName,
    );
    expect(getStrategyPluginSource).toHaveBeenCalledWith(
      'DoubleTap',
      '/project',
      moduleName,
    );
    await expect(
      getRuntimeStrategyPackageMetadata({
        strategyName: 'DoubleTap',
        projectRoot: '/project',
        strategyModule: moduleName,
      }),
    ).resolves.toMatchObject({
      strategyPackage: moduleName,
      strategyPackageVersion: '3.2.1',
    });
  });

  it('treats Git disabled as entries paused even without a controls key', async () => {
    mockLoadTradejsConfig.mockResolvedValueOnce({
      runtime: {
        deployments: {
          production: {
            ...runtimeConfig.deployments.production,
            strategies: {
              DoubleTap: {
                ...runtimeConfig.deployments.production.strategies.DoubleTap,
                enabled: false,
              },
            },
          },
        },
      },
    });
    const { loadResolvedRuntimeStrategies } = await import(
      '../runtimeStrategies'
    );

    await expect(
      loadResolvedRuntimeStrategies({
        userName: 'root',
        projectRoot: '/project',
        deploymentId: 'production',
      }),
    ).resolves.toEqual([
      expect.objectContaining({ controlState: 'entries_paused' }),
    ]);
  });

  it('rejects a missing runtime declaration without a legacy fallback', async () => {
    mockLoadTradejsConfig.mockResolvedValueOnce({});
    const { listRuntimeDeployments } = await import('../runtimeStrategies');

    await expect(
      listRuntimeDeployments({ userName: 'root', projectRoot: '/project' }),
    ).rejects.toThrow('Runtime declaration is required');
  });

  it('rejects release-era fields in a strategy declaration', async () => {
    mockLoadTradejsConfig.mockResolvedValueOnce({
      runtime: {
        deployments: {
          production: {
            ...runtimeConfig.deployments.production,
            strategies: {
              DoubleTap: {
                ...runtimeConfig.deployments.production.strategies.DoubleTap,
                releaseVersion: 4,
              },
            },
          },
        },
      },
    });
    const { listRuntimeDeployments } = await import('../runtimeStrategies');

    await expect(
      listRuntimeDeployments({ userName: 'root', projectRoot: '/project' }),
    ).rejects.toThrow('Invalid runtime strategy declaration');
  });

  it.each(['', ' ', 42])(
    'rejects an invalid strategy module: %p',
    async (moduleName) => {
      mockLoadTradejsConfig.mockResolvedValueOnce({
        runtime: {
          deployments: {
            production: {
              ...runtimeConfig.deployments.production,
              strategies: {
                DoubleTap: {
                  ...runtimeConfig.deployments.production.strategies.DoubleTap,
                  module: moduleName,
                },
              },
            },
          },
        },
      });
      const { listRuntimeDeployments } = await import('../runtimeStrategies');

      await expect(
        listRuntimeDeployments({ userName: 'root', projectRoot: '/project' }),
      ).rejects.toThrow('Invalid runtime strategy declaration');
    },
  );

  it('rejects an invalid strategy-owned config before resolving runtime', async () => {
    jest.doMock('../strategy', () => ({
      getStrategyEntry: jest.fn(async () => ({
        parseConfig: () => {
          throw new Error('DoubleTap.TRESHOLD is not allowed');
        },
      })),
      getStrategyCreator: jest.fn(async () => jest.fn()),
      getStrategyPluginSource: jest.fn(
        async () => '@tradejs/strategy-double-tap',
      ),
    }));
    const { loadResolvedRuntimeStrategies } = await import(
      '../runtimeStrategies'
    );

    await expect(
      loadResolvedRuntimeStrategies({
        userName: 'root',
        projectRoot: '/project',
        deploymentId: 'production',
      }),
    ).rejects.toThrow('DoubleTap.TRESHOLD is not allowed');
  });

  it('rejects a stale package manifest instead of trusting its version', async () => {
    jest.doMock('node:fs/promises', () => ({
      readFile: jest.fn(async (filePath: string) => {
        if (filePath.endsWith('runtime-package-manifest.json')) {
          return JSON.stringify({
            schema: 'tradejs-runtime-package-manifest/v1',
            projectSha: 'a'.repeat(40),
            packages: {
              '@tradejs/strategy-double-tap': '3.1.0',
              '@tradejs/node': '3.2.0',
            },
          });
        }
        if (
          filePath.endsWith(
            'node_modules/@tradejs/strategy-double-tap/package.json',
          )
        ) {
          return JSON.stringify({ version: '3.2.0' });
        }
        if (filePath.endsWith('node_modules/@tradejs/node/package.json')) {
          return JSON.stringify({ version: '3.2.0' });
        }
        throw new Error('not found');
      }),
    }));
    const { loadResolvedRuntimeStrategies } = await import(
      '../runtimeStrategies'
    );

    await expect(
      loadResolvedRuntimeStrategies({
        userName: 'root',
        projectRoot: '/project',
        deploymentId: 'production',
      }),
    ).rejects.toThrow(
      'Runtime package manifest mismatch for @tradejs/strategy-double-tap: declared=3.1.0 installed=3.2.0',
    );
  });

  it('computes stable revisions and changes them for semantic input changes', async () => {
    const { computeStrategyRevision } = await import('../runtimeStrategies');
    const base = {
      strategyName: 'DoubleTap',
      strategyPackage: '@tradejs/strategy-double-tap',
      strategyPackageVersion: '3.2.0',
      strategyDependencyVersions: {
        '@tradejs/core': '3.2.0',
        '@tradejs/strategy-kit': '3.0.1',
      },
      runtimePackageVersion: '3.2.0',
      strategyConfig: { INTERVAL: '15', LONG: { enable: true } },
    };

    expect(computeStrategyRevision(base)).not.toBe(
      computeStrategyRevision({
        ...base,
        strategyConfig: { ...base.strategyConfig, LEVERAGE: 20 },
      }),
    );
    expect(computeStrategyRevision(base)).toBe(
      computeStrategyRevision({
        ...base,
        strategyConfig: { LONG: { enable: true }, INTERVAL: '15' },
      }),
    );
    expect(computeStrategyRevision(base)).not.toBe(
      computeStrategyRevision({
        ...base,
        strategyPackageVersion: '3.2.1',
      }),
    );
    expect(computeStrategyRevision(base)).not.toBe(
      computeStrategyRevision({
        ...base,
        strategyDependencyVersions: {
          ...base.strategyDependencyVersions,
          '@tradejs/strategy-kit': '3.0.2',
        },
      }),
    );
    expect(computeStrategyRevision(base)).not.toBe(
      computeStrategyRevision({
        ...base,
        strategyConfig: { INTERVAL: '15', LONG: { enable: false } },
      }),
    );
  });

  it('computes the same deployment composition id for reordered sets', async () => {
    const { computeDeploymentCompositionId } = await import(
      '../runtimeStrategies'
    );
    const base = {
      deploymentId: 'production',
      connectorName: 'bybit',
      provider: 'bybit',
      accountId: 'bybit-main',
      enabled: true,
      assetClasses: ['spot', 'linear'],
      strategies: [
        {
          strategyName: 'DoubleTap',
          strategyRevision: 'sr1:0123456789abcdef',
          enabled: true,
          selection: { tickers: ['BTCUSDT', 'ETHUSDT'] },
        },
      ],
    };

    expect(computeDeploymentCompositionId(base)).toBe(
      computeDeploymentCompositionId({
        ...base,
        assetClasses: ['linear', 'spot'],
        strategies: [
          {
            ...base.strategies[0],
            selection: { tickers: ['ETHUSDT', 'BTCUSDT'] },
          },
        ],
      }),
    );
  });

  it.each([
    { tickers: [] },
    { tickers: ['BTCUSDT', 'BTCUSDT'] },
    { tickers: ['BTCUSDT', ' '] },
  ])('rejects an invalid deployment ticker set: %j', async (invalid) => {
    mockLoadTradejsConfig.mockResolvedValueOnce({
      runtime: {
        deployments: {
          production: {
            ...runtimeConfig.deployments.production,
            ...invalid,
          },
        },
      },
    });
    const { listRuntimeDeployments } = await import('../runtimeStrategies');

    await expect(
      listRuntimeDeployments({ userName: 'root', projectRoot: '/project' }),
    ).rejects.toThrow('Invalid runtime deployment declaration');
  });

  it('rejects duplicate strategy-selection tickers', async () => {
    mockLoadTradejsConfig.mockResolvedValueOnce({
      runtime: {
        deployments: {
          production: {
            ...runtimeConfig.deployments.production,
            strategies: {
              DoubleTap: {
                ...runtimeConfig.deployments.production.strategies.DoubleTap,
                selection: { tickers: ['BTCUSDT', 'BTCUSDT'] },
              },
            },
          },
        },
      },
    });
    const { listRuntimeDeployments } = await import('../runtimeStrategies');

    await expect(
      listRuntimeDeployments({ userName: 'root', projectRoot: '/project' }),
    ).rejects.toThrow('Invalid runtime strategy declaration');
  });

  it('identifies a project-local strategy by the exact project package', async () => {
    jest.doMock('node:fs/promises', () => ({
      readFile: jest.fn(async (filePath: string) => {
        if (filePath.endsWith('runtime-package-manifest.json')) {
          return JSON.stringify({
            schema: 'tradejs-runtime-package-manifest/v1',
            projectSha: 'a'.repeat(40),
            packages: {
              '@tradejs/example-sandbox': '1.0.0',
              '@tradejs/node': '3.2.0',
            },
          });
        }
        if (filePath === '/project/package.json') {
          return JSON.stringify({
            name: '@tradejs/example-sandbox',
            version: '1.0.0',
          });
        }
        if (filePath.endsWith('node_modules/@tradejs/node/package.json')) {
          return JSON.stringify({ name: '@tradejs/node', version: '3.2.0' });
        }
        throw new Error('not found');
      }),
    }));
    jest.doMock('../strategy', () => ({
      getStrategyEntry: jest.fn(async () => ({
        parseConfig: (config: Record<string, unknown>) => config,
      })),
      getStrategyCreator: jest.fn(async () => jest.fn()),
      getStrategyPluginSource: jest.fn(
        async () => './src/plugins/sandboxStrategy.plugin.ts',
      ),
    }));
    const { getRuntimeStrategyPackageMetadata } = await import(
      '../runtimeStrategies'
    );

    await expect(
      getRuntimeStrategyPackageMetadata({
        strategyName: 'SandboxDeterministicSignal',
        projectRoot: '/project',
      }),
    ).resolves.toEqual({
      strategyPackage: '@tradejs/example-sandbox',
      strategyPackageVersion: '1.0.0',
      strategyDependencyVersions: {},
      runtimePackageVersion: '3.2.0',
    });
  });

  it('rejects a deployment whose canonical trading account is missing', async () => {
    jest.doMock('@tradejs/infra/tradingAccounts', () => ({
      resolveTradingAccount: jest.fn(async () => null),
    }));
    const { loadResolvedRuntimeStrategies } = await import(
      '../runtimeStrategies'
    );

    await expect(
      loadResolvedRuntimeStrategies({
        userName: 'root',
        projectRoot: '/project',
        deploymentId: 'production',
      }),
    ).rejects.toThrow('Trading account not found: bybit-main');
  });

  it('rejects a runtime manifest without an exact Project SHA', async () => {
    jest.doMock('node:fs/promises', () => ({
      readFile: jest.fn(async (filePath: string) => {
        if (filePath.endsWith('runtime-package-manifest.json')) {
          return JSON.stringify({
            schema: 'tradejs-runtime-package-manifest/v1',
            projectSha: 'unknown',
            packages: {
              '@tradejs/strategy-double-tap': '3.2.0',
              '@tradejs/node': '3.2.0',
            },
          });
        }
        throw new Error('not found');
      }),
    }));
    const { listRuntimeDeployments } = await import('../runtimeStrategies');

    await expect(
      listRuntimeDeployments({ userName: 'root', projectRoot: '/project' }),
    ).rejects.toThrow('Invalid runtime package manifest');
  });
});
