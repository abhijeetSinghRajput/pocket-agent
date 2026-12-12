_Effective December 12, 2026_

Pocket Agent is operated by Abhijeet Singh Rajput. This policy applies to the Pocket Agent website, mobile app, hosted service and PC agent. Contact [Pocket Agent support](mailto:abhijeet62008@gmail.com) for privacy questions or requests.

## What Pocket Agent collects

- **Account and device information.** We use your name, email address, profile picture when available, sign-in and session information, paired device names, operating systems, connection status and notification tokens to run and secure your account.
- **Chat and activity.** Pocket Agent synchronizes the messages, agent output, tool activity, approvals and attachments you choose to share or that your connected sessions report. Project names, paths, and content included in a message, tool result or attachment can appear in your history. Live shell output is kept on your paired PC and relayed while you watch it.
- **Diagnostics and security.** We process operational logs and connection information to keep the service available, investigate issues and protect accounts. If you contact us, we use the information you send to answer your request.

## Google Sign-In and Gmail

Google Sign-In uses your Google account identifier, name, email address and profile picture to create or sign you in to Pocket Agent and display your profile. Connecting Gmail under MCP is a separate, optional authorization. The connected account's verified email, name and profile picture, when Google supplies them, identify the account in Pocket Agent. The label you assign helps you distinguish it from other connected accounts.

When you use Gmail through a connected coding agent, the PC agent calls Google's Gmail MCP service. It uses the following permissions only to provide the requested Gmail features.

- **`gmail.modify`** reads and searches email, works with drafts, sends email when you approve the action, and updates mailbox state such as labels, read status, archiving and trash where supported.
- Custom OAuth connections may additionally request `gmail.readonly` and `gmail.compose` for reading and draft/send functionality.

The paired Windows PC stores the access and refresh tokens of each connected Google account (Gmail, Google Search Console and other Google connections) in its local credential vault, protected with Windows DPAPI for the signed-in Windows user. For managed OAuth, Pocket Agent keeps its Google application secret on the backend. The PC sends authorization-code exchange and refresh requests over authenticated HTTPS to the backend, which temporarily processes tokens to communicate with Google and returns them to that PC. The backend does not persist these tokens or send them to the mobile app. Custom OAuth connections exchange and refresh tokens directly from the PC using the configured custom client. The hosted service stores connection display details, settings and status for the app.

Email details needed to approve an action can be displayed in an open approval and are removed when the approval closes. Push notifications omit the email preview. When you authorize an agent to access Gmail, results are returned to that agent. If the agent runs through a third-party AI provider, the provider may process those results to answer the request. Information included in an agent's chat output can appear in synchronized chat history.

## Google Search Console

Connecting Google Search Console under MCP is a separate, optional authorization for each Google account. When a connected coding agent uses it, the PC agent calls Google's Search Console API directly from your PC with that account's token. It uses the following permission only to provide the Search Console features you request.

- **`webmasters`** lists your Search Console properties and your permission level, reads search performance data, URL inspection results and sitemaps, and, when you approve the action, adds or removes properties and submits or removes sitemaps.

Results are returned to the coding agent that asked for them and are not stored by the hosted service, except where they appear in an agent's synchronized chat output. The same token storage, Limited Use and third-party AI provider terms described for Gmail apply.

Pocket Agent uses and transfers Google user data only to provide or improve user-facing features you request, subject to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including its Limited Use requirements. We do not sell Google user data, use it for advertising or use it to train generalized AI or machine learning models. We do not permit human access to Google user data unless you affirmatively allow access to specific data, it is necessary for security or legal compliance, or the data has been aggregated and anonymized for internal operations as allowed by that policy.

## Sharing and security

Hosting, storage, authentication and push notification providers process information needed to deliver those services. The coding agents and MCP providers you connect receive information needed to perform the actions you request. Their own terms and privacy policies apply to their services. We may disclose information when legally required or as permitted by the applicable Google data policy for security purposes. Pocket Agent uses authenticated requests, encrypted transport for the hosted service and pairing to restrict access to your devices and account.

## Retention, disconnection and deletion

Account and pairing records are retained while needed to operate the service. Hosted agent events are normally pruned after 30 days. Uploaded attachment files are normally removed after 30 days, and their previews can remain in chat history. Security and audit records can be retained longer for service integrity and legal obligations. Files and history on your PC follow the settings of the PC and your coding agent.

Remove a connection in MCP to remove it from Pocket Agent. You can also revoke Pocket Agent's Google access in [your Google Account connections](https://myaccount.google.com/connections). Revoking a grant stops future access through it. To request deletion of your Pocket Agent account and associated hosted data, email [Pocket Agent support](mailto:abhijeet62008@gmail.com?subject=Pocket%20Agent%20account%20deletion) from your account address. We verify the request and delete the associated data, subject to applicable legal or security retention obligations. You can also use this contact to request access to or correction of your information.

We publish changes to this policy on this page and update the effective date.
