#!/bin/sh
# Creates the app buckets and keys listed in buckets.json. Safe to re-run: existing keys and
# buckets are kept, permissions and CORS are (re)applied. Runs as an Argo CD PostSync hook
# (bucket-provisioner.yaml).
#
# Each entry: bucket, keyId (GK + 24 hex, also referenced by the app's manifests), keyName,
# secret (a Bitwarden key, mounted as a file under $KEYS_DIR), optional corsOrigins, optional
# expireDays (Garage deletes objects that much older; its lifecycle worker runs once a day),
# optional formerName (a renamed bucket: its new name is added as a second alias of the existing
# bucket, so objects and URLs under the old name keep working).
set -eu

ADMIN="${GARAGE_ADMIN_URL:-http://garage.garage.svc.cluster.local:3903}"
S3="${GARAGE_S3_URL:-http://garage.garage.svc.cluster.local:3900}"
REGION="${GARAGE_S3_REGION:-us-east-1}" # must equal s3_region in garage.toml
CONFIG="${BUCKETS_CONFIG:-/config/buckets.json}"
KEYS_DIR="${KEYS_DIR:-/keys}"

s3put() { # bucket subresource xml key_id secret: an S3 config PUT, signed with the bucket's key
  curl -fsS -X PUT --aws-sigv4 "aws:amz:$REGION:s3" --user "$4:$5" \
    -H "Content-MD5: $(printf '%s' "$3" | openssl md5 -binary | base64)" \
    -H "Content-Type: application/xml" --data-binary "$3" "$S3/$1?$2" >/dev/null
}

api() { # method endpoint [json]
  curl -fsS -X "$1" -H "Authorization: Bearer $GARAGE_ADMIN_TOKEN" -H "Content-Type: application/json" \
    "$ADMIN/v2/$2" ${3:+--data "$3"}
}

until api GET GetClusterHealth >/dev/null 2>&1; do echo "waiting for garage"; sleep 2; done

jq -c '.[]' "$CONFIG" | while read -r entry; do
  get() { printf '%s' "$entry" | jq -r "$1"; }
  bucket=$(get .bucket)
  key_id=$(get .keyId)
  key_name=$(get .keyName)
  secret_file="$KEYS_DIR/$(get .secret)"
  [ -s "$secret_file" ] || { echo "error: $bucket: missing secret $secret_file" >&2; exit 1; }
  secret=$(cat "$secret_file")

  if ! key_info=$(api GET "GetKeyInfo?id=$key_id" 2>/dev/null); then
    api POST ImportKey "$(jq -n --arg id "$key_id" --arg s "$secret" --arg n "$key_name" \
      '{accessKeyId: $id, secretAccessKey: $s, name: $n}')" >/dev/null
    echo "$bucket: key $key_name imported"
  elif [ "$(printf '%s' "$key_info" | jq -r .name)" != "$key_name" ]; then
    api POST "UpdateKey?id=$key_id" "$(jq -n --arg n "$key_name" '{name: $n}')" >/dev/null
    echo "$bucket: key renamed to $key_name"
  fi

  bucket_id=$(api GET "GetBucketInfo?globalAlias=$bucket" 2>/dev/null | jq -r '.id // empty' || true)
  former=$(get '.formerName // empty')
  if [ -z "$bucket_id" ] && [ -n "$former" ]; then
    bucket_id=$(api GET "GetBucketInfo?globalAlias=$former" 2>/dev/null | jq -r '.id // empty' || true)
    if [ -n "$bucket_id" ]; then
      api POST AddBucketAlias "$(jq -n --arg b "$bucket_id" --arg a "$bucket" '{bucketId: $b, globalAlias: $a}')" >/dev/null
      echo "$bucket: alias added to bucket $former"
    fi
  fi
  if [ -z "$bucket_id" ]; then
    bucket_id=$(api POST CreateBucket "$(jq -n --arg b "$bucket" '{globalAlias: $b}')" | jq -r .id)
    echo "$bucket: bucket created"
  fi

  api POST AllowBucketKey "$(jq -n --arg b "$bucket_id" --arg k "$key_id" \
    '{bucketId: $b, accessKeyId: $k, permissions: {read: true, write: true, owner: true}}')" >/dev/null

  # Browsers upload with presigned URLs, so public buckets need CORS for the app's origin.
  origins=$(get '.corsOrigins // [] | map("<AllowedOrigin>\(.)</AllowedOrigin>") | join("")')
  if [ -n "$origins" ]; then
    cors="<CORSConfiguration><CORSRule>$origins<AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3600</MaxAgeSeconds></CORSRule></CORSConfiguration>"
    s3put "$bucket" cors "$cors" "$key_id" "$secret"
  fi

  # Buckets of short-lived environments (previews) clean themselves up.
  days=$(get '.expireDays // empty')
  if [ -n "$days" ]; then
    lifecycle="<LifecycleConfiguration><Rule><ID>expire</ID><Status>Enabled</Status><Expiration><Days>$days</Days></Expiration><AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>"
    s3put "$bucket" lifecycle "$lifecycle" "$key_id" "$secret"
  fi
  echo "$bucket: ok"
done
