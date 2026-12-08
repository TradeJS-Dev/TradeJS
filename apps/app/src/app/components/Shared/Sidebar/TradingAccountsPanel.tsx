'use client';

import { useActionConfirmation } from '#shared/ActionConfirmation';
import { useCallback, useEffect, useState } from 'react';
import {
  Box,
  Button,
  Field,
  Flex,
  HStack,
  IconButton,
  Input,
  NativeSelect,
  Stack,
  Text,
} from '@chakra-ui/react';
import { FiEdit2 } from 'react-icons/fi';
import type { MarketUniverse } from '@tradejs/types';
import { toaster } from '#ui';

type PublicTradingAccount = {
  id: string;
  label: string;
  provider: string;
  enabled: boolean;
  readOnly?: boolean;
  isDefault?: boolean;
  universes: MarketUniverse[];
  environment: 'mainnet' | 'testnet';
  hasApiKey: boolean;
  hasApiSecret: boolean;
  maskedApiKey: string;
  maskedApiSecret: string;
};

const providerLabel = (provider: string) =>
  provider === 'hyperliquid'
    ? 'Hyperliquid'
    : provider === 'bybit'
      ? 'Bybit'
      : provider;

const credentialLabels = (provider: string) =>
  provider === 'hyperliquid'
    ? { apiKey: 'Account wallet address', apiSecret: 'API wallet private key' }
    : { apiKey: 'BYBIT_API_KEY', apiSecret: 'BYBIT_API_SECRET' };

const FieldInput = ({
  label,
  value,
  onChange,
  type,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
}) => (
  <Field.Root>
    <Field.Label>{label}</Field.Label>
    <Input
      value={value}
      type={type}
      onChange={(event) => onChange(event.target.value)}
    />
  </Field.Root>
);

type CredentialFieldName = 'apiKey' | 'apiSecret';

const AccountCredentialField = ({
  label,
  savedValue,
  value,
  editing,
  onEdit,
  onChange,
}: {
  label: string;
  savedValue: string;
  value: string;
  editing: boolean;
  onEdit: () => void;
  onChange: (value: string) => void;
}) => (
  <Field.Root width="full">
    <Field.Label>{label}</Field.Label>
    <HStack align="stretch" width="full">
      {editing ? (
        <Input
          flex="1"
          minW="0"
          type="password"
          value={value}
          placeholder={`Enter a new ${label}`}
          onChange={(event) => onChange(event.target.value)}
          autoFocus
          fontFamily="mono"
        />
      ) : (
        <Flex
          flex="1"
          minW="0"
          h="10"
          px="3"
          borderWidth="1px"
          borderColor="whiteAlpha.200"
          borderRadius="md"
          bg="blackAlpha.300"
          align="center"
          color={savedValue ? 'gray.200' : 'gray.500'}
          cursor="default"
          userSelect="none"
        >
          <Text
            width="full"
            overflow="hidden"
            whiteSpace="nowrap"
            textOverflow="ellipsis"
            fontFamily={savedValue ? 'mono' : undefined}
          >
            {savedValue || 'Not set'}
          </Text>
        </Flex>
      )}
      <IconButton
        aria-label={`Edit ${label}`}
        size="md"
        colorPalette="teal"
        variant={editing ? 'solid' : 'outline'}
        flexShrink={0}
        onClick={onEdit}
      >
        <FiEdit2 />
      </IconButton>
    </HStack>
  </Field.Root>
);

export const TradingAccountsPanel = () => {
  const confirmAction = useActionConfirmation();
  const [accounts, setAccounts] = useState<PublicTradingAccount[]>([]);
  const [saving, setSaving] = useState<'account' | 'default' | null>(null);
  const [settingDefaultId, setSettingDefaultId] = useState('');
  const [accountDraft, setAccountDraft] = useState({
    id: '',
    label: '',
    apiKey: '',
    apiSecret: '',
  });
  const [addingAccount, setAddingAccount] = useState(false);
  const [newProvider, setNewProvider] = useState<'bybit' | 'hyperliquid'>(
    'bybit',
  );
  const [newHyperliquidEnvironment, setNewHyperliquidEnvironment] =
    useState<PublicTradingAccount['environment']>('testnet');
  const newCredentials = credentialLabels(newProvider);
  const [editingCredentials, setEditingCredentials] = useState<
    Record<CredentialFieldName, boolean>
  >({ apiKey: false, apiSecret: false });

  const load = useCallback(async () => {
    const accountsResponse = await fetch('/api/user/trading-accounts');
    if (accountsResponse.ok) {
      const payload = (await accountsResponse.json()) as {
        accounts?: PublicTradingAccount[];
      };
      const nextAccounts = payload.accounts ?? [];
      setAccounts(nextAccounts);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const saveAccount = async () => {
    setSaving('account');
    try {
      const normalizedLabel = accountDraft.label.trim();
      const baseId =
        normalizedLabel
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'account';
      const existing = accounts.find(({ id }) => id === accountDraft.id);
      const provider = existing?.provider ?? newProvider;
      const generatedId = `${provider}-${baseId}`;
      const id =
        accountDraft.id ||
        (accounts.some((account) => account.id === generatedId)
          ? `${generatedId}-${Date.now().toString(36)}`
          : generatedId);
      const response = await confirmAction('/api/user/trading-accounts', {
        method: 'POST',
        title: 'Save trading account',
        body: {
          ...accountDraft,
          id,
          provider,
          enabled: existing?.enabled ?? true,
          readOnly: existing?.readOnly ?? false,
          universes:
            existing?.universes ??
            (provider === 'hyperliquid' ? ['crypto'] : ['crypto', 'tradfi']),
          environment:
            existing?.environment ??
            (provider === 'hyperliquid'
              ? newHyperliquidEnvironment
              : 'mainnet'),
          isDefault:
            existing?.isDefault ??
            !accounts.some((account) => account.provider === provider),
        },
      });
      if (!response) return;
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(payload.error || 'Save failed');
      setAccountDraft({
        id: '',
        label: '',
        apiKey: '',
        apiSecret: '',
      });
      setAddingAccount(false);
      setEditingCredentials({ apiKey: false, apiSecret: false });
      await load();
      toaster.create({ title: 'Trading account saved', type: 'success' });
    } catch (error) {
      toaster.create({
        title: error instanceof Error ? error.message : 'Save failed',
        type: 'error',
      });
    } finally {
      setSaving(null);
    }
  };

  const editCredential = (
    account: PublicTradingAccount,
    field: CredentialFieldName,
  ) => {
    setAddingAccount(false);
    if (accountDraft.id !== account.id) {
      setAccountDraft({
        id: account.id,
        label: account.label,
        apiKey: '',
        apiSecret: '',
      });
      setEditingCredentials({
        apiKey: field === 'apiKey',
        apiSecret: field === 'apiSecret',
      });
      return;
    }
    setEditingCredentials((current) => ({ ...current, [field]: true }));
  };

  const makeDefault = async (account: PublicTradingAccount) => {
    setSaving('default');
    setSettingDefaultId(account.id);
    try {
      const response = await confirmAction('/api/user/trading-accounts', {
        method: 'POST',
        title: 'Change default trading account',
        body: {
          id: account.id,
          label: account.label,
          provider: account.provider,
          enabled: account.enabled,
          readOnly: account.readOnly,
          universes: account.universes,
          environment: account.environment,
          isDefault: true,
        },
      });
      if (!response) return;
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(payload.error || 'Save failed');
      await load();
      toaster.create({
        title: 'Default trading account updated',
        type: 'success',
      });
    } catch (error) {
      toaster.create({
        title: error instanceof Error ? error.message : 'Save failed',
        type: 'error',
      });
    } finally {
      setSaving(null);
      setSettingDefaultId('');
    }
  };

  return (
    <Box
      borderWidth="1px"
      borderColor="border.emphasized"
      borderRadius="lg"
      p={4}
      bg="bg.panel"
    >
      <Stack gap={4}>
        <Box>
          <Text fontWeight="600">Trading accounts</Text>
          <Text fontSize="sm" color="fg.muted">
            Trading account credentials used by active strategies.
          </Text>
        </Box>

        {accounts.map((account) => {
          const isEditingAccount = accountDraft.id === account.id;
          const credentials = credentialLabels(account.provider);
          const hasChanges = Boolean(
            isEditingAccount &&
              (accountDraft.apiKey.trim() || accountDraft.apiSecret.trim()),
          );
          return (
            <Stack
              key={account.id}
              borderWidth={accounts.length > 1 ? '1px' : '0'}
              borderColor="border.emphasized"
              borderRadius="md"
              p={accounts.length > 1 ? 3 : 0}
              gap={3}
            >
              <Flex justify="space-between" align="center" gap={3}>
                <Box>
                  <Text fontWeight="600">{account.label}</Text>
                  <Text fontSize="xs" color="fg.muted">
                    {providerLabel(account.provider)} ·{' '}
                    {account.universes.join(' · ')} · {account.environment}
                  </Text>
                </Box>
                <Flex align="center" gap={2}>
                  <Text
                    fontSize="xs"
                    color={account.enabled ? 'green.300' : 'red.300'}
                  >
                    {account.isDefault
                      ? 'default'
                      : account.enabled
                        ? 'enabled'
                        : 'disabled'}
                  </Text>
                  {!account.isDefault && account.enabled && (
                    <Button
                      size="xs"
                      variant="outline"
                      colorPalette="teal"
                      loading={
                        saving === 'default' && settingDefaultId === account.id
                      }
                      onClick={() => makeDefault(account)}
                    >
                      Make default
                    </Button>
                  )}
                </Flex>
              </Flex>
              <AccountCredentialField
                label={credentials.apiKey}
                savedValue={account.maskedApiKey}
                value={isEditingAccount ? accountDraft.apiKey : ''}
                editing={isEditingAccount && editingCredentials.apiKey}
                onEdit={() => editCredential(account, 'apiKey')}
                onChange={(apiKey) =>
                  setAccountDraft((draft) => ({ ...draft, apiKey }))
                }
              />
              <AccountCredentialField
                label={credentials.apiSecret}
                savedValue={account.maskedApiSecret}
                value={isEditingAccount ? accountDraft.apiSecret : ''}
                editing={isEditingAccount && editingCredentials.apiSecret}
                onEdit={() => editCredential(account, 'apiSecret')}
                onChange={(apiSecret) =>
                  setAccountDraft((draft) => ({ ...draft, apiSecret }))
                }
              />
              <Flex justify="flex-end">
                <Button
                  colorPalette="teal"
                  loading={saving === 'account' && isEditingAccount}
                  disabled={!hasChanges}
                  onClick={saveAccount}
                >
                  Save
                </Button>
              </Flex>
            </Stack>
          );
        })}

        {(accounts.length === 0 || addingAccount) && (
          <Stack gap={3}>
            <Text fontSize="sm" fontWeight="600">
              Connect account
            </Text>
            <Field.Root>
              <Field.Label>Exchange</Field.Label>
              <NativeSelect.Root>
                <NativeSelect.Field
                  value={newProvider}
                  onChange={(event) => {
                    setNewHyperliquidEnvironment('testnet');
                    setNewProvider(
                      event.target.value === 'hyperliquid'
                        ? 'hyperliquid'
                        : 'bybit',
                    );
                    setAccountDraft((draft) => ({
                      ...draft,
                      apiKey: '',
                      apiSecret: '',
                    }));
                  }}
                >
                  <option value="bybit">Bybit</option>
                  <option value="hyperliquid">Hyperliquid</option>
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
            </Field.Root>
            {newProvider === 'hyperliquid' && (
              <Field.Root>
                <Field.Label>Network</Field.Label>
                <NativeSelect.Root>
                  <NativeSelect.Field
                    value={newHyperliquidEnvironment}
                    onChange={(event) => {
                      setNewHyperliquidEnvironment(
                        event.target.value === 'mainnet'
                          ? 'mainnet'
                          : 'testnet',
                      );
                      setAccountDraft((draft) => ({
                        ...draft,
                        apiKey: '',
                        apiSecret: '',
                      }));
                    }}
                  >
                    <option value="testnet">Testnet</option>
                    <option value="mainnet">Mainnet</option>
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
              </Field.Root>
            )}
            <FieldInput
              label="Account name"
              value={accountDraft.label}
              onChange={(label) =>
                setAccountDraft((draft) => ({ ...draft, label }))
              }
            />
            <FieldInput
              label={newCredentials.apiKey}
              type="password"
              value={accountDraft.apiKey}
              onChange={(apiKey) =>
                setAccountDraft((draft) => ({ ...draft, apiKey }))
              }
            />
            <FieldInput
              label={newCredentials.apiSecret}
              type="password"
              value={accountDraft.apiSecret}
              onChange={(apiSecret) =>
                setAccountDraft((draft) => ({ ...draft, apiSecret }))
              }
            />
            <Flex justify="flex-end" gap={2}>
              {accounts.length > 0 && (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setAddingAccount(false);
                    setAccountDraft({
                      id: '',
                      label: '',
                      apiKey: '',
                      apiSecret: '',
                    });
                  }}
                >
                  Cancel
                </Button>
              )}
              <Button
                colorPalette="teal"
                loading={saving === 'account'}
                disabled={
                  !accountDraft.label.trim() ||
                  !accountDraft.apiKey.trim() ||
                  !accountDraft.apiSecret.trim()
                }
                onClick={saveAccount}
              >
                Connect
              </Button>
            </Flex>
          </Stack>
        )}

        {accounts.length > 0 && !addingAccount && (
          <Button
            alignSelf="flex-start"
            size="sm"
            variant="outline"
            colorPalette="teal"
            onClick={() => {
              setAccountDraft({
                id: '',
                label: '',
                apiKey: '',
                apiSecret: '',
              });
              setEditingCredentials({ apiKey: false, apiSecret: false });
              setNewHyperliquidEnvironment('testnet');
              setAddingAccount(true);
            }}
          >
            Add another account
          </Button>
        )}
      </Stack>
    </Box>
  );
};
