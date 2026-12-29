import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadNetworkRegistry, type NetworkRegistry } from './network_registry.js';

let reg: NetworkRegistry;
beforeAll(async () => { reg = await loadNetworkRegistry('test/fixtures/networks'); });

describe('NetworkRegistry', () => {
  it('resolves vectorize fields for a type (public only, weighted)', () => {
    const fields = reg.vectorizeFields('purple_dot', 'provider', 'profile_1.0');
    expect(fields).toEqual([
      { path: 'service_details', weight: 2 },
      { path: 'services_offered', weight: 1 },
    ]);
  });
  it('reads guardian_consent_required per domain, failing closed when unknown', () => {
    expect(reg.guardianConsentRequired('purple_dot', 'seeker')).toBe(true);
    expect(reg.guardianConsentRequired('purple_dot', 'provider')).toBe(false);
    expect(reg.guardianConsentRequired('purple_dot', 'aggregator')).toBe(true);
    expect(reg.guardianConsentRequired('nope', 'seeker')).toBe(true);
  });

  it('treats a configured domain without guardian_consent_required as not age-gated, as Signals-DPG does', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'networks-'));
    await writeFile(join(dir, 'n.json'), JSON.stringify({ id: 'n', domains: [{ id: 'provider', item_schemas: {} }] }));
    const r = await loadNetworkRegistry(dir);
    expect(r.guardianConsentRequired('n', 'provider')).toBe(false);
    expect(r.guardianConsentRequired('n', 'other')).toBe(true);
  });

  it('lists the configured networks; any other item_network is an exchange id', () => {
    expect(reg.networkIds().sort()).toEqual(['action_rules', 'purple_dot']);
    expect(reg.networkOf('purple_dot')).toBe('purple_dot');
    expect(reg.networkOf('exchange-b.local')).toBe('exchange-b.local');
  });

  it('maps an exchange id to the exchange network, and refuses an unknown one', async () => {
    const withExchange = await loadNetworkRegistry('test/fixtures/networks', { exchangeNetworkId: 'purple_dot' });
    expect(withExchange.networkOf('exchange-b.local')).toBe('purple_dot');
    expect(withExchange.networkOf('action_rules')).toBe('action_rules');
    expect(withExchange.vectorizeFields(withExchange.networkOf('exchange-b.local'), 'provider', 'profile_1.0'))
      .toEqual(reg.vectorizeFields('purple_dot', 'provider', 'profile_1.0'));
    await expect(loadNetworkRegistry('test/fixtures/networks', { exchangeNetworkId: 'blue_dot' }))
      .rejects.toThrow(/EXCHANGE_NETWORK_ID=blue_dot/);
  });

  it('allows seeker -> provider per the actions matrix', () => {
    expect(reg.isInteractionAllowed('purple_dot', 'seeker', 'provider')).toBe(true);
  });
  it('denies provider -> seeker (no such interaction)', () => {
    expect(reg.isInteractionAllowed('purple_dot', 'provider', 'seeker')).toBe(false);
  });
  it('does not treat a cross-network interaction as a same-network allow', () => {
    // fixture has seeker -> blue_dot/aggregator; querying it as a purple_dot
    // (same-network) interaction must be denied — to_network must equal the network.
    expect(reg.isInteractionAllowed('purple_dot', 'seeker', 'aggregator')).toBe(false);
  });
  it('isInteractionAllowedAcross matches a cross-network interaction (refer: purple_dot/seeker -> blue_dot/aggregator)', () => {
    expect(reg.isInteractionAllowedAcross('purple_dot', 'seeker', 'blue_dot', 'aggregator')).toBe(true);
  });
  it('isInteractionAllowedAcross matches a same-network interaction (apply: purple_dot seeker -> provider)', () => {
    expect(reg.isInteractionAllowedAcross('purple_dot', 'seeker', 'purple_dot', 'provider')).toBe(true);
  });
  it('isInteractionAllowedAcross denies pairs that do not match the matrix', () => {
    // `refer` targets blue_dot/aggregator, not purple_dot/aggregator
    expect(reg.isInteractionAllowedAcross('purple_dot', 'seeker', 'purple_dot', 'aggregator')).toBe(false);
    // reverse direction is not defined
    expect(reg.isInteractionAllowedAcross('purple_dot', 'provider', 'purple_dot', 'seeker')).toBe(false);
    // right domains, wrong source network (no actions defined under blue_dot in the fixture)
    expect(reg.isInteractionAllowedAcross('blue_dot', 'seeker', 'blue_dot', 'aggregator')).toBe(false);
  });
  it('lists the action types defined in network.json', () => {
    expect(reg.actionTypes('action_rules').sort()).toEqual(['apply', 'connect']);
    expect(reg.actionTypes('ghost')).toEqual([]);
  });
  it('accept, reject and cancel groups are the matching metric_categories buckets across interactions', () => {
    expect(reg.statusGroup('action_rules', 'accept')).toEqual({ statuses: ['shortlisted', 'accepted'], negate: false });
    expect(reg.statusGroup('action_rules', 'reject')).toEqual({ statuses: ['not_selected', 'declined'], negate: false });
    expect(reg.statusGroup('action_rules', 'cancel')).toEqual({ statuses: ['withdrawn', 'expired'], negate: false });
  });
  it('create group = not closed: the closed buckets plus the fixed list, negated', () => {
    const create = reg.statusGroup('action_rules', 'create');
    expect(create.negate).toBe(true);
    expect([...create.statuses].sort()).toEqual([
      'accepted', 'cancelled', 'completed', 'declined', 'expired', 'not_selected', 'rejected', 'shortlisted', 'withdrawn',
    ]);
    for (const s of ['created', 'submitted', 'invited']) expect(create.statuses).not.toContain(s);
  });
  it('a network without metric_categories has only the fixed closed list and empty buckets', () => {
    expect([...reg.statusGroup('purple_dot', 'create').statuses].sort()).toEqual([
      'accepted', 'cancelled', 'completed', 'declined', 'rejected', 'withdrawn',
    ]);
    expect(reg.statusGroup('purple_dot', 'reject')).toEqual({ statuses: [], negate: false });
  });
  it('knows whether a domain is served', () => {
    expect(reg.hasDomain('purple_dot', 'provider')).toBe(true);
    expect(reg.hasDomain('purple_dot', 'ghost')).toBe(false);
  });
});
