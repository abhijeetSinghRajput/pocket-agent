import type { IntegrationPreview } from '@pocket-agent/protocol';

/**
 * What an integration action does (an MCP tool through Pocket Agent's gateway): the server's own
 * question when it asked, and for email the To / Subject / start of the body. Integration
 * approvals are Allow once / Deny, plus "Allow for this session" when the PC offers a chat approval
 * (PC 3.4.0+: one kind of work in this chat, at most an hour; never sending).
 */
export function IntegrationDetails({
  preview,
  remember,
}: {
  preview: IntegrationPreview;
  /** What the PC's chat approval would cover, when offered. */
  remember?: string | null;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="integration-details">
      <div className="flex flex-wrap gap-1.5">
        <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium">
          {preview.integrationName}
        </span>
        {preview.sensitive && (
          <span className="rounded-full bg-warning/15 px-2.5 py-0.5 text-xs font-medium text-warning">
            Sensitive action
          </span>
        )}
        {preview.connection?.isDefault && (
          <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium">Default account</span>
        )}
      </div>
      {preview.connection && (
        <div data-testid="integration-account">
          <p className="text-xs font-medium text-muted-foreground">Account</p>
          <p className={preview.connection.providerConnections > 1 ? 'text-sm font-medium' : 'text-sm'}>
            {[preview.connection.label ?? 'Not named yet', preview.connection.identity]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
      )}
      {preview.message ? <p className="text-sm text-foreground/85">{preview.message}</p> : null}
      {preview.fields.length > 0 && (
        <dl className="max-h-56 overflow-auto rounded-lg border bg-muted/40 px-3 py-2.5 text-sm">
          {preview.fields.map((f) => (
            <div key={f.label} className="py-1">
              <dt className="text-xs font-medium text-muted-foreground">{f.label}</dt>
              <dd className="[overflow-wrap:anywhere] whitespace-pre-wrap">{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="text-xs text-muted-foreground">
        {remember
          ? 'Allow runs this once. “Allow for this session” covers only what it names, in this chat, for up to 1 hour.'
          : 'Allow runs this once. Pocket Agent never remembers it for next time.'}
      </p>
    </div>
  );
}
