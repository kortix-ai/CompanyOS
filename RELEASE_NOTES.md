New accounts start a 7-day free trial, and private temp files in the terminal app

### New

- **New accounts start a 7-day free trial with a card.** A new person's first workspace opens the trial Checkout: 500 credits and managed models for 7 days, no charge today, then $50 a month on Credits until they cancel in Billing. Without a card the workspace has no credits, and the billing window offers the trial again. Billing shows the trial's last day as the first charge date. Workspaces already on Free keep their 500 monthly credits. /pricing leads with the Free trial, and "Start for free" buttons now say "Sign up". (#14106)

### Improved

- **The docs load their fonts from Kortix,** not from Google. (#14097)

### Fixed

- **The terminal app and the CLI keep temp files and attachments private.** Another user on the same computer can no longer read or replace them. (#14098)
- **A security update for a dependency** (protobufjs 7.6.6). (#14100)
- **Releases recover by themselves** from a failed promote step and from Docker Hub rate limits. (#14093, #14095)
