#!/usr/bin/env bash
# Seed a throwaway relay with a small, known dataset so the UI checks have something to
# assert on. Run it with the working directory set to the copy that holds sms_archive.db:
#
#   tools/seed.sh http://127.0.0.1:8765 tokA
#
# DEVICES (default 2) decides how many phones check in: 2 = Samsung Galaxy S22 + Google
# Pixel 7, 1 = only the Samsung, 0 = none (the "no phone registered" empty states).
set -euo pipefail

BASE="${1:?usage: seed.sh <base-url> <api-token>}"
TOKEN="${2:?usage: seed.sh <base-url> <api-token>}"
DEVICES="${DEVICES:-2}"
NOW_MS=$(( $(date +%s) * 1000 ))
NOW_TEXT=$(date -u '+%Y-%m-%d %H:%M:%S UTC')

# POST a JSON body and print the response; a non-2xx is an error, not a silent continue.
post() {
  response=$(curl -sS -w $'\n%{http_code}' -X POST "$BASE$1" \
    -H "Content-Type: application/json; charset=utf-8" \
    -H "Authorization: Bearer $TOKEN" \
    -H "X-SMS-Relay: 1" \
    -d "$2") || { echo "seed: POST $1 could not reach $BASE" >&2; return 1; }
  code=${response##*$'\n'}
  body=${response%$'\n'*}
  if [ "$code" -lt 200 ] || [ "$code" -ge 300 ]; then
    echo "seed: POST $1 failed with $code: $body" >&2
    return 1
  fi
  printf '%s' "$body"
}

# Exact heartbeat payload from docs/companion_app_protocol.md.
heartbeat() {
  payload=$(cat <<EOF
{
  "type": "heartbeat",
  "device_name": "$1",
  "device_type": "Android",
  "android_version": "Android 14 (API 34)",
  "battery_level": $2,
  "is_charging": $3,
  "charge_type": "$4",
  "battery_temp_c": $5,
  "network_connection_mode": "Wi-Fi",
  "signal_status": "Connected",
  "ip_address": "$6",
  "uptime_hours": $7,
  "free_storage_gb": $8,
  "service_enabled": true,
  "total_received": $9,
  "total_forwarded": ${10},
  "total_failed": ${11},
  "latency_ms": ${12},
  "timestamp": $NOW_MS,
  "sent_at_ms": $NOW_MS
}
EOF
)
  post /api/sms "$payload" >/dev/null
}

# POST an SMS and echo the id the relay assigned to it.
sms() {
  body=$(post /api/sms "{\"sender\": \"$1\", \"message\": \"$2\", \"timestamp\": $3}")
  id=$(printf '%s' "$body" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  if [ -z "$id" ]; then
    echo "seed: no id returned for SMS from $1: $body" >&2
    return 1
  fi
  printf '%s' "$id"
}

# Sorting rules are applied at ingest time (app/routing.py:categorize), so the rule has to
# exist before the messages arrive — a rule created afterwards never re-stamps old rows.
post /dashboard/api/category-rules '{"name": "Delivery notices", "enabled": true, "position": 0, "match_sender": "", "match_body": "shipped", "category": "low"}' >/dev/null

# /dashboard/api/devices lists phones most recently seen first, and the flow diagram keys its
# source nodes by that order. The Pixel checks in before the Samsung so the Samsung is src-0 —
# the wire cases in tests/ui/cases.mjs name it by that index.
if [ "$DEVICES" -ge 2 ]; then
  heartbeat "Google Pixel 7" 41 true "AC Wall Charger" 33.8 "192.168.1.57" 12.4 21.0 88 86 2 45
fi
if [ "$DEVICES" -ge 1 ]; then
  heartbeat "Samsung Galaxy S22" 78 false "Unplugged" 29.4 "192.168.1.145" 48.2 34.5 142 140 2 38
fi

first_id=$(sms "HDFC Bank" "Your OTP is 482913. It expires in 10 minutes." $((NOW_MS - 120000)))
second_id=$(sms "Chase" "Verification code 7391 is valid for 30 minutes." $((NOW_MS - 1500000)))
third_id=$(sms "Netflix" "Your subscription renewal was successful." $((NOW_MS - 14400000)))
fourth_id=$(sms "Amazon" "Order #4412 has shipped. Track it in the app." $((NOW_MS - 259200000)))

# The relay stamps received_ts the moment an SMS lands, so every message would read "just now".
# The ages above only show up in the UI (relative times, the code-expiry ring) once received_ts
# is rewound to the phone's own timestamp — which is what a real archive looks like.
for pair in "$first_id 120" "$second_id 1500" "$third_id 14400" "$fourth_id 259200"; do
  id=${pair% *}; age=${pair#* }
  ts=$((NOW_MS / 1000 - age))
  sqlite3 sms_archive.db "UPDATE messages SET received_ts = $ts, received_at = datetime($ts, 'unixepoch') || ' UTC' WHERE id = $id;"
done

# The relay has no channels configured in a throwaway copy, so no delivery rows exist yet.
# Give the newest message a trail two phones can actually read: two failed attempts and one
# success, the shape a resend leaves behind. The retried attempts get distinct times, oldest
# first — deliveries are read in id order, so identical timestamps would make the attempt
# history indistinguishable.
FIRST_SEC=$((NOW_MS / 1000))
sqlite3 sms_archive.db "INSERT INTO deliveries (message_id, channel, status, error, created_at) VALUES
  ($first_id, 'ntfy', 'failed', 'Connection refused', datetime($FIRST_SEC - 90, 'unixepoch') || ' UTC'),
  ($first_id, 'ntfy', 'failed', 'Connection refused', datetime($FIRST_SEC - 60, 'unixepoch') || ' UTC'),
  ($first_id, 'ntfy', 'sent', NULL, '$NOW_TEXT'),
  ($first_id, 'email', 'failed', 'Email channel is not set up', '$NOW_TEXT');"

# The Rules page is empty on a fresh install, so seed a watch rule too.
# "battery" is the metric key in app/watch.py:WATCH_METRICS, not the heartbeat field name.
post /dashboard/api/watch-rules '{"name": "Low battery", "device": null, "metric": "battery", "operator": "below", "threshold": 20, "require_not_charging": false, "channels": [], "repeat_minutes": 0, "notify_recovery": true, "enabled": true}' >/dev/null

# One contact and one group so the Contacts screen and the rule editor's group pickers have
# something real to render. The local peer is trusted for dashboard APIs and post() already
# sends the CSRF header, so no admin token is needed here. Created before the rules because
# the first rule references the group.
contact_id=$(post /dashboard/api/contacts '{"name": "Ada Contact", "email": "ada@example.com"}' \
  | sed -E 's/^\{"id":([0-9]+).*/\1/')
group_id=$(post /dashboard/api/contact-groups "{\"name\": \"Family\", \"member_ids\": [$contact_id]}" \
  | sed -E 's/^\{"id\":([0-9]+).*/\1/')

# Forwarding rules so the routing diagram has wires to draw: one pinned to the first
# seeded phone, one with no phone filter, and one pinned to a phone that never checks in — the
# case where the rule can never fire. A forward rule needs at least one channel, so each points
# at the built-in Email channel, which is never set up in a throwaway copy and therefore sends
# nothing. The first rule also carries the Family group on Cc, so the rule editor's pickers
# and the rule list's group tag have a checked state to render. The fourth puts Family on To —
# the override that replaces a channel's default recipients — so the diagram gets a contact-group
# destination card, wired to that rule in place of the generic Email channel.
post /dashboard/api/rules '{"name": "Bank codes", "enabled": true, "match_sender": "HDFC", "match_body": "", "match_device": "Samsung Galaxy S22", "otp_only": false, "action": "forward", "channel_ids": ["email"], "match_category": "", "email_cc_group_ids": ['"$group_id"'], "position": 0}' >/dev/null
post /dashboard/api/rules '{"name": "Everything else", "enabled": true, "match_sender": "", "match_body": "", "match_device": "", "otp_only": false, "action": "forward", "channel_ids": ["email"], "match_category": "", "position": 1}' >/dev/null
post /dashboard/api/rules '{"name": "Old phone rule", "enabled": true, "match_sender": "", "match_body": "", "match_device": "Ghost Phone", "otp_only": false, "action": "forward", "channel_ids": ["email"], "match_category": "", "position": 2}' >/dev/null
post /dashboard/api/rules '{"name": "Paytm alerts", "enabled": true, "match_sender": "Paytm", "match_body": "", "match_device": "", "otp_only": false, "action": "forward", "channel_ids": ["email"], "match_category": "", "email_to_group_ids": ['"$group_id"'], "position": 3}' >/dev/null

echo "seed: $DEVICES phone(s), 4 messages (first id $first_id), 1 watch rule, 1 sorting rule, 4 rules, contact $contact_id, group $group_id"
