import { describe, expect, it } from 'vitest';
import { readRepoFile, readWorkflow } from '../src/fixtures/repo';

const workflow = readWorkflow('promote-self-host-stable.yml');
const updater = readRepoFile('apps/cli/src/self-host/assets/updater.sh');
const IDENTITY =
  'https://github.com/kortix-ai/CompanyOS/.github/workflows/deploy-prod.yml@refs/heads/prod';
const ISSUER = 'https://token.actions.githubusercontent.com';

describe('Promote Self-Host Stable verifies release image signatures', () => {
  it('installs cosign pinned and verifies the release workflow identity before any :stable move', () => {
    expect(workflow).toContain(
      'uses: sigstore/cosign-installer@6f9f17788090df1f26f669e9d70d6ae9567deba6 # v4.1.2',
    );
    const verifyAt = workflow.indexOf('cosign verify "$IMAGE@$DIGEST"');
    const retagAt = workflow.indexOf('hub docker buildx imagetools create --tag "$IMAGE:stable"');
    expect(verifyAt).toBeGreaterThan(-1);
    expect(retagAt).toBeGreaterThan(verifyAt);
    expect(workflow).toContain(`--certificate-identity "${IDENTITY}"`);
    expect(workflow).toContain(`--certificate-oidc-issuer "${ISSUER}"`);
    expect(workflow).toContain('verified-digests.txt');
  });

  it('re-tags :stable from the verified digest and checks the resulting digest', () => {
    expect(workflow).not.toContain('imagetools create --tag "$IMAGE:stable" "$IMAGE:$VERSION"');
    expect(workflow).toContain('imagetools create --tag "$IMAGE:stable" "$IMAGE@$DIGEST"');
    expect(workflow).toContain('if [ "$STABLE_DIGEST" != "$DIGEST" ]');
  });

  it('binds the self-host updater to the same release workflow identity', () => {
    expect(updater).toContain(`COSIGN_CERTIFICATE_IDENTITY="${IDENTITY}"`);
    expect(updater).toContain(`COSIGN_OIDC_ISSUER="${ISSUER}"`);
  });
});
