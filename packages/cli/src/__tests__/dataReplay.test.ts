/** @jest-environment node */
import { readFile } from 'node:fs/promises';
import { replayProviderExecution } from '@tradejs/node/dataProviders';
import { main } from '../scripts/dataReplay';
jest.mock('node:fs/promises', () => ({ readFile: jest.fn() }));
jest.mock('@tradejs/node/dataProviders', () => ({
  replayProviderExecution: jest.fn(),
}));

it('loads an explicit diagnostic specification and prints only the returned model', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await expect(main([])).rejects.toThrow('Required');
    jest.mocked(readFile).mockResolvedValueOnce('{"symbol":"ETHUSDT"}');
    jest.mocked(replayProviderExecution).mockResolvedValueOnce({ model: true });
    await main(['--spec', 'test.json', '--dataset', 'tardis.bookL2']);
    expect(replayProviderExecution).toHaveBeenCalledWith(
      expect.any(String),
      'tardis.bookL2',
      { symbol: 'ETHUSDT' },
    );
    expect(log).toHaveBeenCalledWith('{"model":true}');
  } finally {
    log.mockRestore();
  }
});
