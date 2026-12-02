import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { ApiError, decideWorkflowApproval, getWorkflowApprovals, getWorkflowRuns } from '../api';
import { useAsync } from '../use-async';

function ErrorBanner({ error }: { error: Error }) {
  return <Banner status="error" title="Something went wrong" description={error.message} />;
}

export function WorkflowsView({ csrfToken }: { csrfToken: string }) {
  const runs = useAsync(() => getWorkflowRuns(), []);
  const approvals = useAsync(() => getWorkflowApprovals(), []);

  const refresh = () => {
    runs.reload();
    approvals.reload();
  };

  const decide = async (id: string, decision: 'approved' | 'denied') => {
    try {
      await decideWorkflowApproval(csrfToken, { id, decision });
      refresh();
    } catch (err) {
      if (err instanceof ApiError) refresh();
      else throw err;
    }
  };

  if (
    (runs.error instanceof ApiError && runs.error.status === 403) ||
    (approvals.error instanceof ApiError && approvals.error.status === 403)
  ) {
    return (
      <EmptyState
        title="Workflows unavailable"
        description="You do not have permission to view workflow runs or the approval inbox. Ask a workspace owner to grant workspace/workflows:read."
      />
    );
  }

  return (
    <VStack gap={6}>
      <Heading level={1}>Workflows</Heading>
      <Text>Run history and the local approval inbox. Starts and installs stay in the CLI.</Text>

      <VStack gap={3}>
        <HStack gap={2} align="center" justify="between">
          <Heading level={2}>Approval inbox</Heading>
          <Button label="Refresh" variant="secondary" onClick={refresh} />
        </HStack>
        {approvals.error ? <ErrorBanner error={approvals.error} /> : null}
        {approvals.data && approvals.data.approvals.length === 0 ? (
          <EmptyState title="No pending approvals" description="Nothing waiting for a decision." />
        ) : null}
        {approvals.data && approvals.data.approvals.length > 0 ? (
          <List density="compact">
            {approvals.data.approvals.map((a) => (
              <ListItem
                key={a.id}
                label={`${a.stepId} · ${a.runId}`}
                description={a.id}
                endContent={
                  <HStack gap={2}>
                    <Button
                      label="Approve"
                      size="sm"
                      onClick={() => void decide(a.id, 'approved')}
                    />
                    <Button
                      label="Deny"
                      size="sm"
                      variant="secondary"
                      onClick={() => void decide(a.id, 'denied')}
                    />
                  </HStack>
                }
              />
            ))}
          </List>
        ) : null}
      </VStack>

      <VStack gap={3}>
        <Heading level={2}>Run history</Heading>
        {runs.error ? <ErrorBanner error={runs.error} /> : null}
        {runs.data && runs.data.runs.length === 0 ? (
          <EmptyState
            title="No workflow runs"
            description="Use platform workflow test|run to start one."
          />
        ) : null}
        {runs.data && runs.data.runs.length > 0 ? (
          <List density="compact">
            {runs.data.runs.map((r) => (
              <ListItem
                key={r.id}
                label={`${r.workflowId}@${r.workflowVersion}`}
                description={r.id}
                endContent={<Badge label={r.status} />}
              />
            ))}
          </List>
        ) : null}
      </VStack>
    </VStack>
  );
}
