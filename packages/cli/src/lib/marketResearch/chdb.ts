import { spawnSync } from 'node:child_process';

// The optional Python wheel stays out of runtime images and unrelated CLI commands.
const bridge = `
import json, sys, tempfile, chdb
from chdb import session
if chdb.__version__ != "4.5.1":
    raise RuntimeError("Expected chdb==4.5.1")
with tempfile.TemporaryDirectory(dir=".") as scratch:
    db = session.Session(path=scratch + "/db")
    try:
        for query in json.load(sys.stdin):
            result = db.query(query, "JSONEachRow")
            if str(result).strip():
                print(str(result))
    finally:
        db.close()
`;

export function queryMarketFiles(cwd: string, queries: string[]): unknown[] {
  const settings = ` SETTINGS max_threads=1,max_parsing_threads=1,max_memory_usage=2147483648,
 max_bytes_before_external_sort=1073741824,max_bytes_before_external_group_by=1073741824,
 max_temporary_data_on_disk_size_for_query=4294967296,
 output_format_json_quote_64bit_integers=0,output_format_parquet_compression_method='zstd'`;
  const python = process.env.TRADEJS_CHDB_PYTHON;
  const child = spawnSync(
    python || 'uv',
    [
      ...(python
        ? []
        : [
            'run',
            '--no-project',
            '--python',
            '3.12',
            '--with',
            'chdb==4.5.1',
            'python',
          ]),
      '-I',
      '-c',
      bridge,
    ],
    {
      cwd,
      encoding: 'utf8',
      input: JSON.stringify(queries.map((q) => q + settings)),
      maxBuffer: 16 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: cwd,
        OMP_NUM_THREADS: '1',
        OPENBLAS_NUM_THREADS: '1',
        VECLIB_MAXIMUM_THREADS: '1',
        MKL_NUM_THREADS: '1',
        NUMEXPR_MAX_THREADS: '1',
      },
    },
  );
  if (child.error || child.status !== 0)
    throw new Error(
      'chDB failed (install uv or set TRADEJS_CHDB_PYTHON to Python with chdb==4.5.1): ' +
        (child.error?.message ??
          (child.stderr || child.signal || 'no result').slice(-2200)),
    );
  return child.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}
