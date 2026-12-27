# AI operations dashboard rehearsal

This offline tool prepares private CloudFormation candidates. It does not run AWS commands, publish artifacts or execute change sets. The optional staging helper reads the previously published Agent Builder template during the existing asset workflow.

## Local validation

From `source/infrastructure`, run `npm ci`, `npm run build` and `npx jest --runInBand --coverage=false test/ai-operations`. The tests build the real CDK use-case stack with synthetic application identities, exercise the three forward transitions and their reversals, and substitute a local AWS CLI for staging. For the full suite, run `bash source/scripts/verify-ci-parity.sh` from the repository root.

## Private inputs

Use the [Inputs and Snapshot types](release.ts) for a reviewed, access-controlled JSON file outside the repository. Never check in templates, bindings, stack identifiers or generated files.

- Supply the 12-digit account as a string, the exact current staged `AgentBuilderStack` template as `staged`, its reviewed `stagedHash` and the parsed dashboard body as `combined`. Use null for an absent combined view.
- Provide one source per workload in stable order, starting with Expense Reconciliation, then Spend and Resident Assistant. Each `target` contains its exact `name`, immutable `stackId` ARN in us-east-1 and current `mode` (`standalone`, `redirect` or `retired`). Keep the mapping between stack IDs and workloads under owner review.
- Each source needs its pinned standalone `original` template, reviewed `originalHash`, current root template as `current`, parsed standalone dashboard body as `live` (null after retirement), and [bindings](views.ts). Pass only `UseCaseUUID`, `ExistingCognitoUserPoolId` and `ExistingCognitoUserPoolClient` in `parameters`. Populate `physical` by logical resource ID with `type` and physical `id` for referenced Cognito and WebSocket API resources.
- Use [fingerprint](plan.ts) for canonical JSON SHA-256. Pin hashes from independently reviewed originals. If an ordinary application update changed the root, review and pin its new standalone form first. No fallback to a locally synthesized application template.

## Local commands

Run from `source/infrastructure` after building. The destination directory must be new.

```sh
node ai-operations/cli.js prepare "$SNAPSHOT" "$NEW_VIEW_DIRECTORY"
node ai-operations/cli.js prepare "$SNAPSHOT" "$NEW_STEP_DIRECTORY" "Expense Reconciliation" redirect
node ai-operations/cli.js review "$REVIEW" "$PROPOSED_TEMPLATE" "$CHANGE_SET" "$CURRENT_STACK"
```

The first command emits only the independent dashboard template. Verify the entire live combined body before redirecting. The second emits one application candidate (`root.json`), the matching managed-update candidate (`future.json`) and a review record. Keep the private, versioned originals for reversal. Review the exact proposed template, full change set and current stack object, including parameter resolution and tags. Check nested changes, dynamic references, permissions and actual viewer access separately. An empty or failed change set cannot advance the release.

Only one application changes per step. Redirect all three links before retiring any view. If recovery is necessary, return retired views to redirect mode before restoring standalone links. Recheck the real state between steps. A stale staged version or mismatch requires reconciliation before another step.

## Publication boundary

The managed-update template carries the reviewed modes in private metadata. It applies exceptions only to exact stack ARNs, leaving new stacks on standalone dashboards. Normal asset staging reads the prior template in the existing CDK bucket before upload. It requires list and read access and stops on a failed read or an incompatible registered chart definition. Verify those permissions before enabling the change. Dashboard-only pushes skip automatic asset and UI publication. Mixed application pushes retain normal staging.

Keep application edits and staging paused while coordinating the two candidates in an approved release window. Do not publish the fresh CDK assembly over an existing deployment. Require separate review of the application change set and the matching versioned managed template, verify current hashes again, then validate both results before resuming edits. An interrupted pair requires restoring the prior matched versions. Regenerate and check the combined dashboard whenever a referenced resource changes. There is no automatic refresh service. See the [release guide](../../../docs/CI_AND_DEPLOYMENT.md).
