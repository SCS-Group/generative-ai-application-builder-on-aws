#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Preserve approved exceptions on ordinary asset releases. Never publish anything here.
set -euo pipefail
umask 077
bucket=$1 region=$2 account=$3 fresh=$4 work=$5
key=AgentBuilderStack.template.json
# A missing key is normal on initial bootstrap. Permission and network errors must fail staging.
listing=$(aws s3api list-objects-v2 --bucket "$bucket" --region "$region" --expected-bucket-owner "$account" \
    --prefix "$key" --output json)
count=$(jq -er --arg key "$key" '[.Contents[]? | select(.Key == $key)] | length' <<<"$listing")
if [[ "$count" == 0 ]]; then exit 0; fi
[[ "$count" == 1 ]]
aws s3api get-object --bucket "$bucket" --region "$region" --expected-bucket-owner "$account" \
    --key "$key" "$work/previous.json" >/dev/null
# ts-node is already installed for cdk synth. No dependency installation in this step.
here=$(cd "$(dirname "$0")/.." && pwd)
"$here/node_modules/.bin/ts-node" --transpile-only --project "$here/tsconfig.json" \
    "$here/ai-operations/cli.ts" stage "$work/previous.json" "$fresh" "$account" "$work/$key"
