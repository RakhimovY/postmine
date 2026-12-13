#!/bin/sh
# Select overlays from the private file only. Never pass values on the command line.
if [ "$1" = -f ] && [ "$2" = selfhost/compose.web.yaml ]; then
  overlays=$(env -i PATH="$PATH" node --input-type=module -e '
    import { creditCapField, envPath, loadConfig, readMarker, readPrivate } from "./selfhost/config.mjs";
    const text = readPrivate(envPath) ?? "";
    const env = loadConfig(text);
    if (env[creditCapField] && text.split(/\r?\n/).includes(readMarker)) console.log("twitterapi");
    if (env.X_CLIENT_ID) console.log("x");
  ') || exit 1
  for overlay in $overlays; do
    # Upgrade inspects the web project, then starts only its isolated database.
    case "$overlay:$3:$4" in
      twitterapi:ps:--all|twitterapi:-f:selfhost/compose.upgrade.yaml) continue ;;
    esac
    set -- -f "selfhost/compose.$overlay.yaml" "$@"
  done
fi

project=${COMPOSE_PROJECT_NAME:-postmine-local}
if [ "$1" = db-mounts ]; then
  # A detached upgrade can own the volume under a different Compose project.
  set -- ps --all --filter "volume=${project}_db" \
    --filter status=running --filter status=paused --filter status=restarting \
    --format '{{.Label "com.docker.compose.project"}}:{{.Label "com.docker.compose.service"}}:{{.Label "com.docker.compose.oneoff"}}'
else
  set -- compose --env-file .env.selfhost.local -f selfhost/compose.yaml "$@"
fi

# Probe the same saved Docker context as Compose, with no inherited overrides.
exec env -i PATH="$PATH" HOME="$HOME" COMPOSE_PROJECT_NAME="$project" POSTMINE_VOLUME_PROJECT="$project" \
  docker "$@"
