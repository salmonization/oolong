import {describe, expect, it} from 'vitest';
import TEMPLATE from '../templates/mihomo.yaml';
import {parseRules, renderMihomo, SubNode} from '../src/sub';

const NODE: SubNode = {
  label: 'n1',
  server: '203.0.113.1',
  port: 443,
  tuic: {
    certSha256: 'ab'.repeat(32),
    sni: 'a.example.com',
    congestionControl: 'bbr',
  },
};

describe('renderMihomo', () => {
  it('expands every placeholder line at its indentation', () => {
    const out = renderMihomo(TEMPLATE, [NODE], 'u-1', ['DOMAIN,x.com,DIRECT']);
    expect(out).not.toMatch(/^\s*\{\{/m);
    expect(out).toContain('\n  - name: "n1"\n    type: tuic\n');
    expect(out).toContain('\n      - "n1"\n      - DIRECT\n');
    expect(out).toContain('\nrules:\n  - "DOMAIN,x.com,DIRECT"\n');
  });

  it('keeps a rule on one line whatever it holds', () => {
    const rules = parseRules('A,b,c\n\n  injected: {x: 1}  \r\n');
    expect(rules).toEqual(['A,b,c', 'injected: {x: 1}']);
    const out = renderMihomo('rules:\n  {{rules}}\n', [], 'u', rules);
    expect(out).toBe('rules:\n  - "A,b,c"\n  - "injected: {x: 1}"\n');
  });

  it('renders a template with no nodes', () => {
    const out = renderMihomo(TEMPLATE, [], 'u', []);
    expect(out).toMatch(/^proxies:\nproxy-groups:/m);
  });
});
