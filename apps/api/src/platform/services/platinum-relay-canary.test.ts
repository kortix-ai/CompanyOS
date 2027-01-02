import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { expect, test } from 'bun:test';
import { projectImageAllowedForSession } from '../../projects/lib/session-sandbox-metadata';
import { platinumRelayCanaryMetadata, requirePlatinumRelayTemplate } from './platinum-relay-canary';

const scope = { projectId: 'approved-project', templateId: 'tpl_reviewed', configured: true };
const enabled = { platinum_secret_relay_v1: true, platinum_secret_relay_template: 'tpl_reviewed' };

test('enrolls only newly created Platinum sessions in the exact configured canary workspace', () => {
  expect(platinumRelayCanaryMetadata(scope, 'approved-project', 'platinum', true)).toEqual(enabled);
  expect(platinumRelayCanaryMetadata(scope, 'different-project', 'platinum', true)).toEqual({});
  expect(platinumRelayCanaryMetadata(scope, 'approved-project', 'managed_pi', true)).toEqual({});
  expect(platinumRelayCanaryMetadata({ ...scope, configured: false }, 'approved-project', 'platinum', true)).toEqual({});
  expect(platinumRelayCanaryMetadata({ ...scope, templateId: '' }, 'approved-project', 'platinum', true)).toEqual({});
});

test('does not enroll sessions that must boot the platform image', () => {
  const enroll = (agentName: string, repositoryAccess: boolean) =>
    platinumRelayCanaryMetadata(scope, 'approved-project', 'platinum', projectImageAllowedForSession(agentName, repositoryAccess));
  expect(enroll('default', true)).toEqual(enabled);
  expect(enroll(MY_KORTIX_AGENT_NAME, true)).toEqual({});
  expect(enroll('default', false)).toEqual({});
});

test('an enrolled session only boots its reviewed Platinum template, including on replacement', () => {
  expect(requirePlatinumRelayTemplate(enabled, 'platinum', 'tpl_reviewed')).toBe(true);
  expect(() => requirePlatinumRelayTemplate(enabled, 'platinum', null)).toThrow('reviewed Platinum relay template');
  expect(() => requirePlatinumRelayTemplate(enabled, 'platinum', 'tpl_replaced')).toThrow('reviewed Platinum relay template');
  expect(() => requirePlatinumRelayTemplate(enabled, 'managed_pi', 'tpl_reviewed')).toThrow('reviewed Platinum relay template');
  expect(() => requirePlatinumRelayTemplate({ platinum_secret_relay_v1: true }, 'platinum', null)).toThrow('reviewed Platinum relay template');
  expect(requirePlatinumRelayTemplate({}, 'platinum', 'tpl_reviewed')).toBe(false);
});
