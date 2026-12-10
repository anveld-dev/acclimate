import { useState } from 'react';
import type { DeliveryReceipt } from '@anveld/acclimate-sdk';
import { Check } from 'lucide-react';
import { bundleHref } from '../navigation';
import type { CredentialRecovery } from '../lib/credential-recovery';
import {
  CredentialRecoveryNotice,
  CredentialSection,
  type SelectedConnection,
} from './connection-credentials-tab';
import { ConsoleLink } from './console-link';
import { ReceiptTime } from './receipt-time';
import { SdkSetup } from './sdk-setup';
import { Button } from './ui/button';

export function ConnectionSetupTab({
  selected,
  binding,
  bundleName,
  publicApiUrl,
  guideHref,
  tabHref,
  latestReport,
  canManage,
  busy,
  recovery,
  setupStep,
  onSelectStep,
  onRefresh,
  onIssueReadCredential,
  onCheckCreation,
  onCreateReplacement,
  onRevokeCredential,
}: {
  selected: SelectedConnection;
  binding: { workspaceId: string; bundleId: string; channel: string };
  bundleName: string;
  publicApiUrl: string;
  guideHref: string;
  tabHref: (value: string) => string;
  latestReport?: DeliveryReceipt;
  canManage: boolean;
  busy: boolean;
  recovery?: CredentialRecovery;
  setupStep?: string;
  onSelectStep: (step: string) => void;
  onRefresh: () => Promise<void>;
  onIssueReadCredential: (trigger: HTMLElement) => void;
  onCheckCreation: (trigger: HTMLElement) => void;
  onCreateReplacement: (credentialId: string, trigger: HTMLElement) => void;
  onRevokeCredential: (credentialId: string, trigger: HTMLElement) => void;
}) {
  const [checkingDelivery, setCheckingDelivery] = useState(false);
  const readCredential = selected.credentials?.find(
    (item) => item.kind === 'content-read' && !item.revokedAt,
  );
  const setupSteps = [
    { id: 'binding', title: 'Bundle & channel', done: true },
    { id: 'credential', title: 'Read credential', done: Boolean(readCredential) },
    { id: 'delivery', title: 'First delivery', done: Boolean(latestReport) },
  ];
  const doneSteps = setupSteps.filter((step) => step.done).length;
  const currentStep = setupSteps.find((step) => !step.done)?.id ?? 'delivery';
  const shownStep = setupStep ?? currentStep;

  return (
    <>
      <h2 className="sr-only">Connection setup</h2>
      <div className="connection-setup-grid">
        <div className="connection-setup-checklist workspace-panel">
          <div className="connection-setup-progress">
            <span>Setup</span>
            <span>
              {doneSteps} of {setupSteps.length} done
            </span>
            <span className="connection-setup-meter" aria-hidden="true">
              <span
                style={{
                  width: `${(doneSteps / setupSteps.length) * 100}%`,
                }}
              />
            </span>
          </div>
          <ol aria-label="Setup checklist">
            {setupSteps.map((step, index) => (
              <li key={step.id}>
                <button
                  type="button"
                  className="connection-setup-step"
                  aria-current={shownStep === step.id ? 'step' : undefined}
                  onClick={() => onSelectStep(step.id)}
                >
                  <span
                    className="connection-setup-mark"
                    data-state={
                      step.done ? 'done' : step.id === currentStep ? 'current' : 'todo'
                    }
                    aria-hidden="true"
                  >
                    {step.done ? <Check aria-hidden="true" /> : index + 1}
                  </span>
                  <span className="min-w-0">
                    <span className="sr-only">{index + 1}. </span>
                    {step.title}
                    <small>
                      {step.done ? 'Done' : step.id === currentStep ? 'Current' : 'To do'}
                    </small>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </div>
        <div className="min-w-0 space-y-3">
          {shownStep === 'binding' && (
            <section className="workspace-panel connection-step-panel">
              <h3>Bundle &amp; channel</h3>
              <p>
                This connection’s credentials read{' '}
                <ConsoleLink href={bundleHref(binding, 'content')} className="underline">
                  {bundleName}
                </ConsoleLink>{' '}
                on the <code className="connection-channel">{selected.channel}</code> channel.
              </p>
              <div className="connection-step-actions">
                <Button asChild variant="outline">
                  <ConsoleLink href={guideHref}>Full setup guide</ConsoleLink>
                </Button>
              </div>
            </section>
          )}
          {shownStep === 'credential' && (
            <div className="workspace-panel connection-step-panel">
              {!selected.enabled && (
                <p>This connection is revoked; new credentials cannot be issued.</p>
              )}
              <CredentialSection
                kind="content-read"
                selected={selected}
                canManage={canManage}
                busy={busy}
                hasRecovery={Boolean(recovery)}
                onIssue={(_kind, trigger) => onIssueReadCredential(trigger)}
                onRevokeCredential={onRevokeCredential}
              />
              {recovery && (
                <CredentialRecoveryNotice
                  selected={selected}
                  recovery={recovery}
                  busy={busy}
                  canManage={canManage}
                  onCheckCreation={onCheckCreation}
                  onRevokeOriginal={onRevokeCredential}
                  onCreateReplacement={onCreateReplacement}
                />
              )}
            </div>
          )}
          {shownStep === 'delivery' && (
            <section className="workspace-panel connection-step-panel connection-recipe-panel">
              <div className="connection-step-header">
                <div className="min-w-0">
                  <h3>
                    {latestReport ? 'Delivery reported' : 'Waiting for the first delivery'}
                  </h3>
                  <p>
                    {latestReport ? (
                      <>
                        Latest report received <ReceiptTime value={latestReport.receivedAt} />
                      </>
                    ) : (
                      'Install the SDK, configure access, then run the delivery check from your app. With optional reporting enabled, your app’s report appears here.'
                    )}
                  </p>
                </div>
                <Button
                  variant="outline"
                  disabled={checkingDelivery}
                  onClick={async () => {
                    setCheckingDelivery(true);
                    try {
                      await onRefresh();
                    } finally {
                      setCheckingDelivery(false);
                    }
                  }}
                >
                  Refresh delivery reports
                </Button>
              </div>
              <SdkSetup
                state={{
                  ...binding,
                  publicApiUrl,
                  bundleName,
                }}
                role={canManage ? 'admin' : undefined}
                step="delivery"
              />
              <div className="connection-step-actions connection-recipe-footer">
                <span>Optional delivery reports:</span>
                <ConsoleLink href={tabHref('credentials')}>Receipt credentials</ConsoleLink>
                <ConsoleLink href={guideHref + '#reporting'}>Reporting recipe</ConsoleLink>
              </div>
            </section>
          )}
        </div>
      </div>
    </>
  );
}
