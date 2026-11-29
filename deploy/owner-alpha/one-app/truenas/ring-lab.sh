# Sourced by smoke.sh only in its disposable rootful Docker ring run.
ring_admin() { timeout 30 docker exec -i --user 65533:65530 cb-final2-publisher "$program" publisher "$@"; }

pin_ring() {
  local publisher_id pin observed_from observed_to
  stage='pin the ring through the private publisher admin handoff'
  jq -e '.identity == "ring" and .devices == 0 and .enrollmentOpen == false' <<< "$status" >/dev/null
  if viewer ring-challenge > "$work/ring-refusal"; then false; fi
  jq -e '.code == "owner-approval-invalid"' "$work/ring-refusal" >/dev/null
  publisher_id=$(ring_admin ring-site </dev/null)
  viewer ring-genesis "$publisher_id" > "$work/genesis"
  pin=$(jq -er '.fingerprint' "$work/genesis")
  jq -e '.history[0].body.policy | .approvalStrength == "device" and .requireLocalUnlock and .recoveryWaitMs == 259200000' "$work/genesis" >/dev/null
  jq -e '.history' "$work/genesis" > "$work/history.json"
  if ring_admin ring-import < "$work/history.json" > "$work/ring-refusal" 2>&1; then false; fi
  grep -Fq 'genesis-pin-required' "$work/ring-refusal"
  if ring_admin ring-import "$(printf '%064d' 0)" < "$work/history.json" > "$work/ring-refusal" 2>&1; then false; fi
  grep -Fq 'wrong-genesis-pin' "$work/ring-refusal"
  if dep "$node" "$program" publisher ring-site > "$work/ring-refusal" 2>&1; then false; fi
  if ring_admin enroll-code < /dev/null > "$work/ring-refusal" 2>&1; then false; fi
  ring_admin ring-import "$pin" < "$work/history.json" >/dev/null
  viewer ring-status | jq -e --arg pin "$pin" '.ok and .head.ringId == $pin and .head.seq == 0 and .devices == 1' >/dev/null
  pass 'only the publisher admin could pin the correct genesis; no enrollment HTTP listener or legacy code'

  stage='timestamp the signed recovery request in the gatekeeper'
  observed_from=$(dep "$publisher" date +%s%3N)
  viewer ring-extend recovery-start > "$work/history.json"
  ring_admin ring-import < "$work/history.json" >/dev/null
  observed_to=$(dep "$publisher" date +%s%3N)
  recovery=$(viewer ring-status | jq -ce --argjson start "$observed_from" --argjson end "$observed_to" '
    select(.ok and .head.seq == 1 and .devices == 1) | .pendingRecovery
    | select(.observedAt >= $start and .observedAt <= $end and .notBefore == .observedAt + 259200000)
    | {start,observedAt,notBefore}')
  dep "$publisher" sh -euc 'umask 0077; cp -- "$1" "$2"' sh "$checkpoint_file" "$checkpoint/lab-older.json"
  viewer ring-extend add-device > "$work/history.json"
  ring_admin ring-import < "$work/history.json" >/dev/null
  metadata "$publisher" "$checkpoint_file" 65533:65530:600
  dep "$publisher" test ! -e "$pubstate/owners/enrollment.json"
  dep "$publisher" test ! -e "$pubstate/owners/owners.json"
  pass 'the gatekeeper clock started the default 72-hour recovery wait'
}

ring_status() {
  viewer ring-status | jq -e --argjson recovery "$recovery" '
    .ok and .head.seq >= 2 and (.pendingRecovery | {start,observedAt,notBefore}) == $recovery' >/dev/null
}

probe_ring_publish() {
  local probe_job=$1 record=$2
  timeout 30 docker exec -i cb-final2-node bash -euc 'umask 0077; /usr/bin/cat > /tmp/lab-approval' < "$record"
  if node_helper submit-signed "$probe_job" probe > "$work/probe"; then false; fi
  jq -e '.ok == false and .code == "owner-approval-invalid"' "$work/probe" >/dev/null
  dep "$node" rm -- /tmp/lab-approval
  [[ $(dep "$fixture" git -C "$hosted" show-ref) == "$refs" ]]
  dep "$fixture" "${curl_flags[@]}" -f "$fake/_control/report" | jq -e '
    .pushes == [] and (.denied | all(.receive == false or .hadAuthorization == false))' >/dev/null
}

test_ring_rollback() {
  local latest_history_hash
  pass 'both container IDs changed with the same pinned ring and recovery observation'
  stage='reject an exact approval from a removed device'
  viewer ring-extend remove-device > "$work/history.json"
  ring_admin ring-import < "$work/history.json" >/dev/null
  viewer ring-status | jq -e '.ok and .devices == 1 and .head.seq == 3' >/dev/null
  sign_publish "$next_commit" ring-sign second > "$work/removed-approval"
  probe_ring_publish "$job" "$work/removed-approval"
  pass 'a fresh exact signature from the removed device could not reach the forge'

  stage='restore the older protected checkpoint while keeping current signed history'
  sign_publish "$next_commit" ring-sign first > "$work/valid-approval"
  latest_history_hash=$(dep "$publisher" sha256sum "$pubstate/owners/ring-history.json")
  dep "$publisher" sh -euc 'umask 0077; cp -- "$2" "$1.lab-restore"; mv -- "$1.lab-restore" "$1"' sh "$checkpoint_file" "$checkpoint/lab-older.json"
  dep "$publisher" jq -e '.head.seq == 1' "$checkpoint_file" >/dev/null
  [[ $(dep "$publisher" sha256sum "$pubstate/owners/ring-history.json") == "$latest_history_hash" ]]
  if viewer ring-challenge > "$work/ring-refusal"; then false; fi
  jq -e '.code == "owner-approval-invalid"' "$work/ring-refusal" >/dev/null
  probe_ring_publish "$job" "$work/valid-approval"
  pass 'restoring the earlier checkpoint paused fresh challenges and refused a current device approval'

  stage='re-import the newer signed history; confirm the same observed recovery time'
  ring_admin ring-import < "$work/history.json" >/dev/null
  viewer ring-status | jq -e '.ok and .head.seq == 3 and .devices == 1' >/dev/null
  ring_status
  viewer ring-challenge | jq -e '.ok' >/dev/null
  pass 're-importing the newer signed ring restored challenges, not the removed device; still no forge push'
  check_log "$publisher"
  no_canary grep -aEq 'No device can publish yet|^[[:space:]]+Code:|Your recovery code' "$work/log"
}
