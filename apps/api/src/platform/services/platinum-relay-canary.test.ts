import { expect, test } from 'bun:test';
import { platinumRelayCanaryMetadata, requirePlatinumRelayTemplate } from './platinum-relay-canary';

const scope = { projectId: 'approved-project', templateId: 'tpl_reviewed', configured: true };
const enabled = { platinum_secret_relay_v1: true, platinum_secret_relay_template: 'tpl_reviewed' };

test('enrolls only newly created Platinum sessions in the exact configured canary workspace', () => {
  expect(platinumRelayCanaryMetadata(scope, 'approved-project', 'platinum')).toEqual(enabled);
  expect(platinumRelayCanaryMetadata(scope, 'different-project', 'platinum')).toEqual({});
  expect(platinumRelayCanaryMetadata(scope, 'approved-project', 'managed_pi')).toEqual({});
  expect(platinumRelayCanaryMetadata({ ...scope, configured: false }, 'approved-project', 'platinum')).toEqual({});
  expect(platinumRelayCanaryMetadata({ ...scope, templateId: '' }, 'approved-project', 'platinum')).toEqual({});
});

test('an enrolled session only boots its reviewed Platinum template, including on replacement', () => {
  expect(requirePlatinumRelayTemplate(enabled, 'platinum', 'tpl_reviewed')).toBe(true);
  expect(() => requirePlatinumRelayTemplate(enabled, 'platinum', null)).toThrow('reviewed Platinum relay template');
  expect(() => requirePlatinumRelayTemplate(enabled, 'platinum', 'tpl_replaced')).toThrow('reviewed Platinum relay template');
  expect(() => requirePlatinumRelayTemplate(enabled, 'managed_pi', 'tpl_reviewed')).toThrow('reviewed Platinum relay template');
  expect(() => requirePlatinumRelayTemplate({ platinum_secret_relay_v1: true }, 'platinum', null)).toThrow('reviewed Platinum relay template');
  expect(requirePlatinumRelayTemplate({}, 'platinum', 'tpl_reviewed')).toBe(false);
});
