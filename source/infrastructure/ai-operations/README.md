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
node ai-operations/cli.js review "$NEW_STEP_DIRECTORY/review.json" "$FRESH_SNAPSHOT" "$NEW_STEP_DIRECTORY/future.json" "$EVIDENCE"
```

The first command emits only the independent dashboard template. Verify the entire live combined body before redirecting. The second emits one application candidate (`root.json`), the matching managed-update candidate (`future.json`) and a review record. Keep the private, versioned originals for reversal.

For review, refresh the entire snapshot from the current applications, dashboards and staged object. Keep the approved pins. Supply a private [Evidence](release.ts) JSON object from the same operation. Capture the exact update request as `request`, the CreateChangeSet response as `receipt`, the full DescribeChangeSet result as `plan` and the current DescribeStacks stack object as `currentStack`. Use the immutable stack ARN, request nested stacks, and preserve the role, parameters, tags, notification destinations and rollback settings. Disable drift remediation and imports. Fetch the original template by the returned change set ID and save the queried ID and parsed GetTemplate result as `template.changeSetId` and `template.body`. Never substitute the proposed local file for this result.

The offline check compares these inputs. Independently verify their origin, any dynamic references, nested changes, access and actual viewer links. The execution role must be checked against the original request because DescribeChangeSet omits it. Only an available change set with the verified output change may have zero resource changes. A failed or unavailable change set stops the release.

Only one application changes per step. Redirect all three links before retiring any view. If recovery is necessary, return retired views to redirect mode before restoring standalone links. Recheck the real state between steps. A stale staged version or mismatch requires reconciliation before another step.

## Publication boundary

The managed-update template carries the reviewed modes in private metadata. It applies exceptions only to exact stack ARNs, leaving new stacks on standalone dashboards. Verify the management API actually uses the unprefixed `AgentBuilderStack.template.json` key in the us-east-1 CDK bucket. A custom prefix, alternate suffix or different bucket requires separate review.

Normal staging reads the previous root before uploading. Verify list, read and conditional write access and AWS CLI support for PutObject with If-Match and If-None-Match. Publication uses the ETag from that read, or creates only an absent key on bootstrap. On conflict, stop and recheck the latest registry before retrying. Other assets may already be staged. Apply the same conditional write rule to an approved manual publication of the managed template. Dashboard-only pushes skip automatic asset and UI publication. Mixed application pushes retain normal staging.

Keep application edits and staging paused while coordinating the two candidates in an approved release window. Do not publish the fresh CDK assembly over an existing deployment. Require separate review of the application change set and the matching versioned managed template, verify current hashes again, then validate both results before resuming edits. An interrupted pair requires restoring the prior matched versions. Regenerate and check the combined dashboard whenever a referenced resource changes. There is no automatic refresh service. See the [release guide](../../../docs/CI_AND_DEPLOYMENT.md).
