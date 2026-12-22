import type { AiFeatureDefinition, AiFeaturePrimitive } from './aiFeatures';
import type { NewsArchive, NewsGateFeatures } from './news';

export type DataParams = Readonly<Record<string, AiFeaturePrimitive>>;
export type DataInput = {
  dataset: string;
  schemaVersion: number;
  projectionVersion: number;
  mode: 'observe' | 'optional' | 'required';
  params: DataParams;
};
export type DataRequirement = Pick<
  DataInput,
  'dataset' | 'schemaVersion' | 'projectionVersion'
> & {
  fields: readonly string[];
};
export interface DataBinding extends DataInput {
  packageName: string;
  packageVersion: string;
  dependencies: Record<string, string>;
  mappingHash: string;
  fields: readonly string[];
}
export type DataOrigin = 'observed' | 'verified' | 'reconstructed';
export type DataTime =
  | { kind: 'period'; start: number; end: number }
  | {
      kind: 'event';
      scheduledAt: number | null;
      state: 'scheduled' | 'published' | 'cancelled';
    }
  | { kind: 'tick'; eventAt: number; sequence: string };
export type DataRecord = DataTime & {
  subject: string;
  key: string;
  value: DataParams;
  /** Nested source details share the revision and checksum of their parent. */
  children?: readonly DataParams[];
  /** Identifies the access and filters that produced this event revision. */
  scheduleScope?: string;
  publishedAt: number | null;
  /** Optional monotone version at source. Explicit conflicting versions fail the batch. */
  sourceRevision?: number;
  provenance: DataOrigin;
  availableAt?: number;
  proof?: string;
};
export type DataObservation = DataRecord & {
  dataset: string;
  schemaVersion: number;
  revision: number;
  availableAt: number;
  observedAt: number;
};
export type DataRange = { from: number; to: number };
export type DataCoverageInterval = DataRange & {
  subject: string;
  /** Event identities actually returned by a calendar check, including unchanged rows. */
  confirmedKeys?: readonly string[];
  /** Collector supplies the entitlement identity. The host seals the event list. */
  schedule?: {
    access: string;
    paramsHash?: string;
    events?: readonly { key: string; scheduledAt: number }[];
  };
  provenance: DataOrigin;
  availableAt?: number;
  proof?: string;
};
export type DataPage = {
  rows: readonly DataRecord[];
  /** A full-history endpoint can correct archived periods outside this sync window. */
  rechecks?: readonly DataRecord[];
  /** Kept in the import manifest only, never returned as observations. */
  diagnostics?: readonly DataRecord[];
  coverage: readonly DataCoverageInterval[];
  cursor: string | null;
  complete: boolean;
};
export type DataRequest = DataRange & {
  operation: 'sync' | 'backfill';
  params: DataParams;
  subjects: readonly string[];
  cursor: string | null;
  maxRequests: number;
  signal: AbortSignal;
};
export type DataResource = {
  /** One optional {id} segment in the path is filled by read({ pathId }). */
  url: string;
  /** Append two UTC dates to the fixed path. */
  dateRangePath?: true;
  /** A daily gzip file under a fixed resource URL. */
  dailyFile?: true;
  storageHosts?: readonly string[];
  auth?: { header: string; env: string; prefix?: string };
};
export interface ProviderFiles {
  open(sha256: string): AsyncIterable<Uint8Array>;
}
export interface ExecutionArchive extends ProviderFiles {
  snapshot: DataSnapshot;
  partitions(
    dataset: string,
    symbol: string,
    from: number,
    to: number,
  ): Promise<readonly DataPartition[]>;
}
export interface CollectorIO {
  /** Templates containing a single {id} segment are supported by this host. */
  readonly supportsPathId?: true;
  archive?: ProviderFiles & {
    freeBytes: number;
    put(
      source: AsyncIterable<Uint8Array>,
    ): Promise<{ sha256: string; bytes: number }>;
  };
  read(request: {
    /** Stop before starting a request or retry outside a collection window. */
    deadlineAt?: number;
    resource: string;
    /** A single opaque path segment, required only for a declared {id} slot. */
    pathId?: string;
    dateRange?: DataRange;
    file?: { day: number; symbol: string };
    query: Readonly<Record<string, string>>;
  }): AsyncIterable<Uint8Array>;
}
export type DataMapping = DataRange & {
  symbol: string;
  subject: string;
  availableAt: number;
};
export type DataSubject =
  | { kind: 'global' }
  | { kind: 'symbol' }
  | { kind: 'mapped'; mappings: readonly DataMapping[] };
export type DataReader = Readonly<{
  /** Supplied by the host, never by provider parameters. */
  mode?: DataInput['mode'];
  asOf: number;
  subject: string;
  rows: readonly DataObservation[];
  coverage?: readonly (DataCoverageInterval & { availableAt: number })[];
}>;
export type DataFeature = Pick<
  AiFeatureDefinition,
  'unit' | 'scope' | 'description'
> & { ai?: boolean; nullable?: boolean };
export type DataProjection = {
  /** Discrete sources can describe gaps and the last closed period explicitly. */
  status?: 'stale' | 'partial' | 'unavailable';
  periodEnd?: number;
  diagnostics?: DataParams;
  values: DataParams;
  missing?: Readonly<Record<string, string>>;
};
export interface DataPartition extends DataRange {
  sha256: string;
  rows: number;
  indexSha256?: string;
}
interface DataSource {
  id: string;
  schemaVersion: number;
  projectionVersion: number;
  subject: DataSubject;
  lookbackMs: number;
  lookaheadMs?: number;
  maxAgeMs: number;
  /** Align bound feature datasets within one provider to a common UTC day end. */
  dailyGroup?: string;
  /** Global projection reading the global subject of a mapped dataset in this plugin. */
  globalViewOf?: string;
  observeOnly?: boolean;
  /** Complete snapshots of scheduled events in (asOf, asOf + lookaheadMs]. */
  schedule?: true;
  /** A committed cursor is reusable only for the next contiguous sync window. */
  cursorPolicy?: 'resume' | 'restart';
  resources: Readonly<Record<string, DataResource>>;
  parseParams(raw: unknown): DataParams;
  collect(request: DataRequest, io: CollectorIO): AsyncIterable<DataPage>;
}
export type DataSet = DataSource &
  (
    | {
        kind: 'features';
        /** The projector validates its exact sessions or samples, without filling gaps. */
        discrete?: true;
        /** Corrections quarantine the subject instead of advancing the archive. */
        immutable?: true;
        fields: Readonly<Record<string, DataFeature>>;
        project(reader: DataReader, params: DataParams): DataProjection;
      }
    | {
        kind: 'news';
        /** Read visible revisions, including withdrawals, and their checks. */
        revisionHistory?: true;
        project(reader: DataReader, params: DataParams): NewsArchive;
      }
    | {
        kind: 'execution';
        replay?(archive: ExecutionArchive, spec: unknown): Promise<unknown>;
        project(
          reader: DataReader,
          params: DataParams,
        ): readonly DataPartition[];
      }
  );
export type DataProviderEntry = {
  id: string;
  apiVersion: 1;
  datasets: readonly DataSet[];
};
export type DataProviderPlugin = {
  dataProviderEntries: readonly DataProviderEntry[];
};
export type DataStatus =
  | 'available'
  | 'partial'
  | 'stale'
  | 'unavailable'
  | 'unmapped';
export type DataSlice = {
  asOf: number;
  periodEnd?: number;
  status: DataStatus;
  values: DataParams;
  missing: Readonly<Record<string, string>>;
  revisionHash: string;
  diagnostics?: DataParams;
  newsComparison?: {
    baseline: NewsGateFeatures;
    enriched: NewsGateFeatures;
    conflicts: readonly string[];
  };
};
export type ProviderContext = Readonly<Record<string, DataSlice>>;
export type DataSnapshot = { scope: string; sequence: number; hash: string };
export type DataDecision = {
  asOf: number;
  snapshot: DataSnapshot | null;
  manifestHash: string;
  inputs: ProviderContext;
  previousHash?: string;
};
export interface DataRun {
  inputs: readonly DataInput[];
  /** Exact provider packages used by a saved backtest, keyed by dataset. */
  packages?: Readonly<Record<string, { name: string; version: string }>>;
  snapshot?: DataSnapshot | null;
  diagnostic?: boolean;
  bindings?: readonly DataBinding[];
  expected?: ReadonlyMap<number, DataDecision>;
  onDecision?: (decision: DataDecision) => void;
}
