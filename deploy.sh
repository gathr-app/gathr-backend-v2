#!/bin/bash

set -e

PROJECT_ALIAS="$1"
BATCH_SIZE=5
SRC_DIR="./functions/src"
FILES=("instagram.ts" "user.ts" "org.ts")
NODE_VERSION=$(node -v | sed 's/v//')
NODE_MAJOR=$(echo "$NODE_VERSION" | cut -d. -f1)

if [[ "$PROJECT_ALIAS" != "dev" && "$PROJECT_ALIAS" != "prod" ]]; then
  echo "Usage: ./deploy.sh [dev|prod]"
  exit 1
fi

if [[ "$NODE_MAJOR" -ne 20 ]]; then
  echo "Error: Node.js v20 is required. Found: v$NODE_VERSION"
  exit 1
fi

if [[ "$PROJECT_ALIAS" == "prod" ]]; then
  read -p "You are about to deploy to PRODUCTION. Are you sure? (yes/NO): " CONFIRM
  if [[ "$CONFIRM" != "yes" ]]; then
    echo "Aborted."
    exit 1
  fi
fi

echo "Setting Firebase project to $PROJECT_ALIAS..."
firebase use "$PROJECT_ALIAS"

echo "Extracting exported function names..."
FUNCTIONS=()

for FILE in "${FILES[@]}"; do
  FILE_PATH="$SRC_DIR/$FILE"
  if [[ ! -f "$FILE_PATH" ]]; then
    echo "Warning: $FILE_PATH not found, skipping..."
    continue
  fi

  while read -r line; do
    if [[ "$line" =~ ^[[:space:]]*export[[:space:]]+const[[:space:]]+([a-zA-Z0-9_]+)[[:space:]]*= ]]; then
      FUNCTIONS+=("${BASH_REMATCH[1]}")
    fi
  done < "$FILE_PATH"
done

if [[ ${#FUNCTIONS[@]} -eq 0 ]]; then
  echo "No functions found in listed files."
  exit 1
fi

TOTAL=${#FUNCTIONS[@]}
echo "Found $TOTAL functions. Deploying in batches of $BATCH_SIZE..."

for (( i=0; i<TOTAL; i+=BATCH_SIZE )); do
  BATCH=("${FUNCTIONS[@]:i:BATCH_SIZE}")
  ARGS=$(printf "functions:%s," "${BATCH[@]}")
  ARGS="${ARGS%,}"
  echo "Deploying batch: ${BATCH[*]}"
  firebase deploy --only "$ARGS"
  echo "Waiting 30 seconds..."
  sleep 30
done

echo "Deploying Firestore rules, indexes, and storage rules..."
firebase deploy --only firestore:rules,firestore:indexes,storage

echo "Deployment to $PROJECT_ALIAS complete."
