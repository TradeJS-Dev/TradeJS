export const HOURS_OPTIONS = [
  { label: 'Last 24h', value: '24' },
  ...[7, 30, 60, 90, 180, 365].map((days) => ({
    label: `Last ${days}d`,
    value: String(days * 24),
  })),
];
